// src/routes/applicationExport.ts
//
// GET /applications/export?status=shortlisted&state=oyo&…   (admin only)
//
// Streams a CSV of the applications the admin list shows: the same filters
// (utils/applicationFilters.ts), oldest first ("Ogbomoso first" only changes
// the order on screen), with a fixed list of columns. Sensitive fields (ID documents, full address, referees,
// household and disability details, review notes, rejection and KYC reasons)
// are never selected, so they cannot end up in the file.
//
// Every export writes a row to application_export_log before any data is sent;
// if that row can't be written, nothing is exported.
//
// Mounted before the main applications router (see index.ts) so "export" is
// not read as an application id. The gateway also limits this route to admin;
// the role is checked here again in case the service is reached another way.

import { Router, Request, Response } from "express";
import { and, sql, SQL } from "drizzle-orm";
import { db } from "../index";
import { applications } from "../db/schema";
import { buildApplicationFilters, withStatus } from "../utils/applicationFilters";
import {
  verificationOutcomeSql,
  verificationStateSql,
  verificationTotalSql,
  verifiedAtSql,
} from "../utils/verificationStatus";

const router = Router();

const EXPORT_ROLES = new Set(["admin"]);
const BATCH_SIZE = 500;

// The only data that leaves the database. Order = column order in the file.
const exportSelection = {
  id: applications.id,
  firstName: applications.firstName,
  lastName: applications.lastName,
  phone: applications.phone,
  gender: applications.gender,
  age: applications.age,
  state: applications.state,
  lga: applications.lga,
  trainingSiteId: applications.trainingSiteId,
  desiredRoleOption1: applications.desiredRoleOption1,
  desiredRoleOption2: applications.desiredRoleOption2,
  referralCode: applications.referralCode,
  // Yes/no only: the document itself and its links stay in the database.
  idUploaded: sql<boolean>`(${applications.idDocumentId} IS NOT NULL OR ${applications.idDocumentUrl} IS NOT NULL OR ${applications.idUploadedAt} IS NOT NULL)`,
  status: applications.status,
  submittedAt: applications.submittedAt,
  // Verification calls: status and latest result only, never notes.
  verificationState: verificationStateSql,
  verificationOutcome: verificationOutcomeSql,
  verificationTotal: verificationTotalSql,
  verifiedAt: verifiedAtSql,
  // Keyset cursor at full precision (a JS Date would drop the microseconds).
  cursorTs: sql<string>`${applications.submittedAt}::text`,
};

type ExportRow = {
  id: string;
  firstName: string;
  lastName: string;
  phone: string;
  gender: string | null;
  age: string | null;
  state: string | null;
  lga: string | null;
  trainingSiteId: string | null;
  desiredRoleOption1: string | null;
  desiredRoleOption2: string | null;
  referralCode: string | null;
  idUploaded: boolean;
  status: string;
  submittedAt: Date | string | null;
  verificationState: string;
  verificationOutcome: string | null;
  verificationTotal: number | null;
  verifiedAt: string | null;
  cursorTs: string;
};

const COLUMNS: { header: string; value: (r: ExportRow) => unknown }[] = [
  { header: "Application ID", value: (r) => r.id },
  { header: "First Name", value: (r) => r.firstName },
  { header: "Last Name", value: (r) => r.lastName },
  { header: "Phone", value: (r) => r.phone },
  { header: "Gender", value: (r) => r.gender },
  { header: "Age", value: (r) => r.age },
  { header: "State", value: (r) => r.state },
  { header: "LGA", value: (r) => r.lga },
  { header: "Training Site ID", value: (r) => r.trainingSiteId },
  { header: "Track Choice 1", value: (r) => r.desiredRoleOption1 },
  { header: "Track Choice 2", value: (r) => r.desiredRoleOption2 },
  { header: "Referral Code", value: (r) => r.referralCode },
  { header: "ID Uploaded", value: (r) => (r.idUploaded ? "Yes" : "No") },
  { header: "Status", value: (r) => r.status },
  { header: "Submitted At", value: (r) => toIso(r.submittedAt) },
  { header: "Verification Status", value: (r) => r.verificationState },
  { header: "Latest Verification Outcome", value: (r) => r.verificationOutcome },
  { header: "Verification Total Score", value: (r) => r.verificationTotal },
  { header: "Verified At", value: (r) => r.verifiedAt },
];

function toIso(value: Date | string | null): string {
  if (!value) return "";
  const d = value instanceof Date ? value : new Date(value);
  return isNaN(d.getTime()) ? String(value) : d.toISOString();
}

// Quote every cell. Cells starting with = + - @ tab or CR get a leading
// apostrophe so a spreadsheet shows them as text instead of running them as a
// formula (applicants type their own names). Phones starting with "+" are
// affected too, on purpose.
export function csvCell(value: unknown): string {
  let s = value === null || value === undefined ? "" : String(value);
  if (/^[=+\-@\t\r]/.test(s)) s = `'${s}`;
  return `"${s.replace(/"/g, '""')}"`;
}

function csvLine(cells: unknown[]): string {
  return cells.map(csvCell).join(",") + "\r\n";
}

function slug(value: string): string {
  return value.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "");
}

// Wait for the socket to drain when the client reads slower than we write.
// Also resolves if the connection closes, so a cancelled download can't hang.
function write(res: Response, chunk: string): Promise<void> {
  if (res.write(chunk)) return Promise.resolve();
  return new Promise((resolve) => {
    const done = () => {
      res.off("drain", done);
      res.off("close", done);
      resolve();
    };
    res.once("drain", done);
    res.once("close", done);
  });
}

function rowsOf(result: any): any[] {
  return (result?.rows ?? result ?? []) as any[];
}

router.get("/export", async (req: Request, res: Response) => {
  const role = String(req.headers["x-user-role"] || "").toLowerCase();
  if (!EXPORT_ROLES.has(role)) {
    return res.status(403).json({ error: "Only admins can export applications." });
  }

  // ── Filters: the same as the admin list ──
  const built = buildApplicationFilters(req.query as Record<string, unknown>);
  if (!built.ok) return res.status(400).json({ error: built.error });
  const baseWhere = and(...withStatus(built.filters))!;
  const filters = built.filters.summary;
  const rawStatus = built.filters.status ?? "all";
  const stateFilter = filters.state ?? "all";
  const headers = COLUMNS.map((c) => c.header);
  const userId = (req.headers["x-user-id"] as string | undefined) || null;
  const userEmail = (req.headers["x-user-email"] as string | undefined) || null;

  // ── Log first: never export unlogged ──
  let logId: string;
  try {
    const inserted = rowsOf(await db.execute(sql`
      INSERT INTO application_export_log (exported_by, exported_by_email, exported_by_role, filters, columns)
      VALUES (${userId}, ${userEmail}, ${role}, ${JSON.stringify(filters)}::text::jsonb, ${JSON.stringify(headers)}::text::jsonb)
      RETURNING id
    `));
    logId = inserted[0]?.id;
    if (!logId) throw new Error("no id returned");
  } catch (err: any) {
    console.error("[export] Could not write export log:", err?.message || err);
    return res.status(500).json({ error: "The export could not be started. Please try again." });
  }

  const finish = async (outcome: "completed" | "failed" | "aborted", rowCount: number, error?: string) => {
    try {
      await db.execute(sql`
        UPDATE application_export_log
        SET outcome = ${outcome}, row_count = ${rowCount}, error = ${error ?? null}, finished_at = now()
        WHERE id = ${logId}
      `);
    } catch (logErr: any) {
      console.error(`[export] Could not update export log ${logId}:`, logErr?.message || logErr);
    }
  };

  // The response (not the request) closing before res.end() means the
  // browser cancelled the download.
  let aborted = false;
  res.on("close", () => {
    if (!res.writableEnded) aborted = true;
  });

  const date = new Date().toISOString().slice(0, 10);
  const stateLabel = stateFilter === "all" ? "all-states" : stateFilter === "none" ? "no-state" : slug(stateFilter);
  const filename = `EEWYLA_${slug(rawStatus)}_${stateLabel}_${date}.csv`;

  let rowCount = 0;
  try {
    res.status(200);
    res.setHeader("Content-Type", "text/csv; charset=utf-8");
    res.setHeader("Content-Disposition", `attachment; filename="${filename}"`);
    res.setHeader("Cache-Control", "no-store, private");
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.setHeader("X-Export-Id", logId);

    // BOM so spreadsheets read UTF-8 names (e.g. Yoruba diacritics) correctly.
    await write(res, "﻿" + csvLine(headers));

    // Batches by (submitted_at, id): each query stays small and well under the
    // 30 s statement timeout, and rows added meanwhile can't shift the pages.
    let cursor: { ts: string; id: string } | null = null;
    while (!aborted) {
      const where: SQL = cursor
        ? and(baseWhere, sql`(${applications.submittedAt}, ${applications.id}) > (${cursor.ts}::timestamp, ${cursor.id}::uuid)`)!
        : baseWhere;

      const batch = (await db
        .select(exportSelection)
        .from(applications)
        .where(where)
        .orderBy(applications.submittedAt, applications.id)
        .limit(BATCH_SIZE)) as ExportRow[];

      if (batch.length === 0) break;

      await write(res, batch.map((r) => csvLine(COLUMNS.map((c) => c.value(r)))).join(""));
      rowCount += batch.length;

      const last = batch[batch.length - 1];
      cursor = { ts: last.cursorTs, id: last.id };
      if (batch.length < BATCH_SIZE) break;
    }

    if (aborted) {
      await finish("aborted", rowCount);
      return;
    }

    res.end();
    await finish("completed", rowCount);
    console.log(`[export] ${logId}: ${rowCount} row(s), status=${rawStatus}, state=${stateFilter}`);
  } catch (err: any) {
    console.error(`[export] ${logId} failed after ${rowCount} row(s):`, err?.message || err);
    await finish("failed", rowCount, String(err?.message || err).slice(0, 500));
    if (!res.headersSent) {
      return res.status(500).json({ error: "The export failed. Please try again." });
    }
    // Cut the connection so the browser sees a failed download, not a short file.
    res.destroy();
  }
});

export default router;
