// src/routes/verification.ts
//
// GET  /verification/rubric                      call form rules (config/verification-rubric.json)
// GET  /verification/applications                list (20 per page, ?page=&search=&verification=)
// GET  /verification/applications/:id            one applicant
// GET  /verification/applications/:id/attempts   recorded calls, newest first
// POST /verification/applications/:id/attempts   record a call (insert-only)
//
// For the Applicant Verification Team (role applicant_verifier) and admins.
// The gateway allows only those two roles; the role and scope are checked here
// again on every request.
//
//   applicant_verifier  sees SHORTLISTED applicants in their own state only.
//                       The state comes from their account (token), never from
//                       the request. No state, or an unknown one: 403.
//   admin               may pick ?state= and ?status= (list default: shortlisted;
//                       one applicant and its calls: any status).
//
// Calls are never edited or deleted. A correction is a new row with
// correctsId; a verifier may correct only their own calls.
//
// Only the columns listed below leave the database. Never returned: full
// address, email, referees, household and disability details, review notes,
// rejection and KYC reasons, ID documents or links, shortlist reasons.
//
// Every read is written to verification_access_log before data is sent;
// if that fails, nothing is sent. Recorded calls carry the verifier's id.

import { Router, Request, Response } from "express";
import { and, asc, count, eq, sql, SQL } from "drizzle-orm";
import { db } from "../index";
import { applications } from "../db/schema";
import { normalizeState } from "../utils/state";
import { parseJsonArray } from "../utils/shortlistRules";
import { RUBRIC, publicRubric, validateAttempt } from "../utils/verificationRubric";
import { sendMissedCallSms } from "../messaging/applicantMessages";
import {
  callCountSql,
  isoUtc,
  lastCallAtSql,
  lastCallResultSql,
  parseVerificationFilter,
  verificationCondition,
  verificationOutcomeSql,
  verificationStateSql,
} from "../utils/verificationStatus";

const router = Router();

const VERIFIER_ROLE = "applicant_verifier";
const PAGE_SIZE = 20;
const STATUSES = ["pending", "shortlisted", "approved", "rejection_review", "rejected", "archived"] as const;
type Status = (typeof STATUSES)[number];

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const idUploaded = sql<boolean>`(${applications.idDocumentId} IS NOT NULL OR ${applications.idDocumentUrl} IS NOT NULL OR ${applications.idUploadedAt} IS NOT NULL)`;

const listSelection = {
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
  educationLevel: applications.educationLevel,
  idUploaded,
  status: applications.status,
  submittedAt: applications.submittedAt,
  // Verification progress (utils/verificationStatus.ts)
  verificationState: verificationStateSql,
  verificationOutcome: verificationOutcomeSql,
  lastCallAt: lastCallAtSql,
  lastCallResult: lastCallResultSql,
  callCount: callCountSql,
};

const detailSelection = {
  ...listSelection,
  // Education
  fieldOfStudy: applications.fieldOfStudy,
  institution: applications.institution,
  graduationYear: applications.graduationYear,
  // Livestock experience
  hasGoatExperience: applications.hasGoatExperience,
  goatExperienceRating: applications.goatExperienceRating,
  ownsGoatFarm: applications.ownsGoatFarm,
  yearsOperated: applications.yearsOperated,
  highestAnimals: applications.highestAnimals,
  // Digital readiness
  isDigitallyLiterate: applications.isDigitallyLiterate,
  digitalLiteracyRating: applications.digitalLiteracyRating,
  internetUsage: applications.internetUsage,
  devices: applications.devices,
  onlineTraining: applications.onlineTraining,
  // Motivation & commitment
  benefitedBefore: applications.benefitedBefore,
  biggestChallenge: applications.biggestChallenge,
  whyJoin: applications.whyJoin,
  hopesToAchieve: applications.hopesToAchieve,
  willingTraceability: applications.willingTraceability,
  hasAccess: applications.hasAccess,
  willingChampion: applications.willingChampion,
  committedFullTraining: applications.committedFullTraining,
};

type Access =
  | { ok: true; role: string; userId: string | null; state: string | null; status: Status | "all" }
  | { ok: false; httpStatus: number; error: string };

// Works out what this caller may see. Fails closed.
function resolveAccess(req: Request, adminDefaultStatus: Status | "all"): Access {
  const role = String(req.headers["x-user-role"] || "").toLowerCase();
  const userId = (req.headers["x-user-id"] as string | undefined) || null;

  if (role === VERIFIER_ROLE) {
    const state = normalizeState(req.headers["x-user-assigned-state"]);
    if (!state) {
      return { ok: false, httpStatus: 403, error: "No state is assigned to your account. Please ask an admin to assign one." };
    }
    return { ok: true, role, userId, state, status: "shortlisted" };
  }

  if (role === "admin") {
    const rawState = String(req.query.state || "all").trim();
    let state: string | null = null;
    if (rawState !== "all") {
      state = normalizeState(rawState);
      if (!state) return { ok: false, httpStatus: 400, error: 'state must be "all" or a Nigerian state, e.g. "oyo".' };
    }
    const rawStatus = String(req.query.status || adminDefaultStatus).trim();
    if (rawStatus !== "all" && !STATUSES.includes(rawStatus as Status)) {
      return { ok: false, httpStatus: 400, error: `status must be "all" or one of: ${STATUSES.join(", ")}.` };
    }
    return { ok: true, role, userId, state, status: rawStatus as Status | "all" };
  }

  return { ok: false, httpStatus: 403, error: "Access denied." };
}

function scopeConditions(access: Extract<Access, { ok: true }>): SQL[] {
  const conditions: SQL[] = [eq(applications.isDeleted, false)];
  if (access.status !== "all") conditions.push(eq(applications.status, access.status));
  if (access.state) conditions.push(eq(applications.state, access.state));
  return conditions;
}

async function logAccess(entry: {
  userId: string | null;
  role: string;
  action: "list" | "view" | "history";
  applicationId?: string | null;
  filters?: Record<string, unknown> | null;
}) {
  await db.execute(sql`
    INSERT INTO verification_access_log (user_id, user_role, action, application_id, filters)
    VALUES (${entry.userId}, ${entry.role}, ${entry.action}, ${entry.applicationId ?? null},
            ${entry.filters ? JSON.stringify(entry.filters) : null}::jsonb)
  `);
}

// LIKE pattern with the user's text taken literally.
function likePattern(text: string): string {
  return `%${text.replace(/[\\%_]/g, (c) => `\\${c}`)}%`;
}

router.get("/rubric", (req: Request, res: Response) => {
  const access = resolveAccess(req, "all");
  if (!access.ok) return res.status(access.httpStatus).json({ error: access.error });
  return res.json(publicRubric());
});

router.get("/applications", async (req: Request, res: Response) => {
  const access = resolveAccess(req, "shortlisted");
  if (!access.ok) return res.status(access.httpStatus).json({ error: access.error });

  const page = Math.max(1, parseInt(String(req.query.page || 1), 10) || 1);
  const search = String(req.query.search || "").trim().slice(0, 100);
  const verification = parseVerificationFilter(req.query.verification);
  if (!verification.ok) return res.status(400).json({ error: verification.error });

  const conditions = scopeConditions(access);
  if (verification.value) conditions.push(verificationCondition(verification.value));
  if (search) {
    const terms = search.toLowerCase().split(/\s+/).filter(Boolean).slice(0, 5);
    for (const term of terms) {
      const q = likePattern(term);
      const digits = term.replace(/\D/g, "");
      conditions.push(sql`(
        LOWER(${applications.firstName}) LIKE ${q} OR
        LOWER(${applications.lastName}) LIKE ${q}
        ${digits.length >= 4 ? sql`OR regexp_replace(${applications.phone}, '\\D', '', 'g') LIKE ${likePattern(digits)}` : sql``}
      )`);
    }
  }
  const where = and(...conditions);

  try {
    await logAccess({
      userId: access.userId,
      role: access.role,
      action: "list",
      filters: {
        state: access.state ?? "all",
        status: access.status,
        page,
        search: search ? "[given]" : null,
        verification: verification.value ?? "all",
      },
    });
  } catch (err: any) {
    console.error("[verification] Access log error:", err?.message || err);
    return res.status(500).json({ error: "The list could not be loaded. Please try again." });
  }

  try {
    const [{ total }] = await db.select({ total: count() }).from(applications).where(where);
    const rows = await db
      .select(listSelection)
      .from(applications)
      .where(where)
      .orderBy(asc(applications.submittedAt), asc(applications.id))
      .limit(PAGE_SIZE)
      .offset((page - 1) * PAGE_SIZE);

    return res.json({
      applications: rows,
      total: Number(total || 0),
      page,
      limit: PAGE_SIZE,
      totalPages: Math.max(1, Math.ceil(Number(total || 0) / PAGE_SIZE)),
      scope: { state: access.state, status: access.status },
      // Only admins may pick another state or status; the page shows the picker from this.
      canChooseScope: access.role === "admin",
    });
  } catch (err: any) {
    console.error("[verification] List error:", err?.message || err);
    return res.status(500).json({ error: "The list could not be loaded. Please try again." });
  }
});

router.get("/applications/:id", async (req: Request, res: Response) => {
  const access = resolveAccess(req, "all");
  if (!access.ok) return res.status(access.httpStatus).json({ error: access.error });

  const notFound = () => res.status(404).json({ error: "Applicant not found." });
  const id = req.params.id;
  if (!UUID.test(id)) return notFound();

  try {
    const [row] = await db
      .select(detailSelection)
      .from(applications)
      .where(and(eq(applications.id, id), ...scopeConditions(access)))
      .limit(1);

    // Out of scope looks exactly like not found.
    if (!row) return notFound();

    try {
      await logAccess({ userId: access.userId, role: access.role, action: "view", applicationId: id });
    } catch (logErr: any) {
      console.error("[verification] Access log error:", logErr?.message || logErr);
      return res.status(500).json({ error: "The applicant could not be opened. Please try again." });
    }

    return res.json({
      ...row,
      devices: parseJsonArray(row.devices),
      biggestChallenge: parseJsonArray(row.biggestChallenge),
      hasAccess: parseJsonArray(row.hasAccess),
    });
  } catch (err: any) {
    console.error("[verification] Detail error:", err?.message || err);
    return res.status(500).json({ error: "The applicant could not be opened. Please try again." });
  }
});

// ── Recorded calls ──

const attemptSelection = sql`
  id, application_id AS "applicationId", verifier_id AS "verifierId", verifier_email AS "verifierEmail",
  verifier_role AS "verifierRole", ${isoUtc(sql`attempted_at`)} AS "attemptedAt", channel, attempt_result AS "attemptResult",
  scores, total, red_flags AS "redFlags", suggested_outcome AS "suggestedOutcome", outcome,
  outcome_reason AS "outcomeReason", notes, rubric_version AS "rubricVersion", corrects_id AS "correctsId",
  source, ${isoUtc(sql`created_at`)} AS "createdAt",
  EXISTS (SELECT 1 FROM application_verifications c WHERE c.corrects_id = application_verifications.id) AS "corrected"`;

function rowsOf(result: any): any[] {
  return (result?.rows ?? result ?? []) as any[];
}

// Admins see who recorded each call; verifiers see "you" or a colleague.
// canCorrect mirrors the POST rules so the page only offers what will work.
function presentAttempt(row: any, access: Extract<Access, { ok: true }>) {
  const { verifierId, verifierEmail, ...rest } = row;
  const mine = !!access.userId && verifierId === access.userId;
  return {
    ...rest,
    recordedByMe: mine,
    recordedBy: access.role === "admin" ? verifierEmail || verifierId || "Unknown" : mine ? "You" : "Another team member",
    canCorrect: !row.corrected && (access.role === "admin" || mine),
  };
}

// The applicant exists, isn't deleted and is in this caller's scope.
async function inScope(access: Extract<Access, { ok: true }>, id: string): Promise<boolean> {
  const [row] = await db
    .select({ id: applications.id })
    .from(applications)
    .where(and(eq(applications.id, id), ...scopeConditions(access)))
    .limit(1);
  return !!row;
}

router.get("/applications/:id/attempts", async (req: Request, res: Response) => {
  const access = resolveAccess(req, "all");
  if (!access.ok) return res.status(access.httpStatus).json({ error: access.error });

  const notFound = () => res.status(404).json({ error: "Applicant not found." });
  const id = req.params.id;
  if (!UUID.test(id)) return notFound();

  try {
    if (!(await inScope(access, id))) return notFound();

    try {
      await logAccess({ userId: access.userId, role: access.role, action: "history", applicationId: id });
    } catch (logErr: any) {
      console.error("[verification] Access log error:", logErr?.message || logErr);
      return res.status(500).json({ error: "The call history could not be loaded. Please try again." });
    }

    const rows = rowsOf(await db.execute(sql`
      SELECT ${attemptSelection}
      FROM application_verifications
      WHERE application_id = ${id}
      ORDER BY attempted_at DESC, created_at DESC
      LIMIT 200
    `));
    return res.json({ attempts: rows.map((r) => presentAttempt(r, access)) });
  } catch (err: any) {
    console.error("[verification] History error:", err?.message || err);
    return res.status(500).json({ error: "The call history could not be loaded. Please try again." });
  }
});

router.post("/applications/:id/attempts", async (req: Request, res: Response) => {
  const access = resolveAccess(req, "all");
  if (!access.ok) return res.status(access.httpStatus).json({ error: access.error });
  if (!access.userId) return res.status(403).json({ error: "Access denied." });

  const notFound = () => res.status(404).json({ error: "Applicant not found." });
  const id = req.params.id;
  if (!UUID.test(id)) return notFound();

  const checked = validateAttempt(req.body);
  if (!checked.ok) return res.status(400).json({ error: checked.error });
  const a = checked.value;

  try {
    if (!(await inScope(access, id))) return notFound();

    if (a.correctsId) {
      const [target] = rowsOf(await db.execute(sql`
        SELECT id, verifier_id AS "verifierId",
          EXISTS (SELECT 1 FROM application_verifications c WHERE c.corrects_id = application_verifications.id) AS "corrected"
        FROM application_verifications
        WHERE id = ${a.correctsId} AND application_id = ${id}
      `));
      if (!target) return res.status(400).json({ error: "The call being corrected was not found for this applicant." });
      if (target.corrected) return res.status(409).json({ error: "That call has already been corrected. Correct the newer record instead." });
      if (access.role !== "admin" && target.verifierId !== access.userId) {
        return res.status(403).json({ error: "You can only correct calls you recorded." });
      }
    }

    // A double-clicked Save shouldn't record the same call twice.
    const [recent] = rowsOf(await db.execute(sql`
      SELECT id FROM application_verifications
      WHERE application_id = ${id} AND verifier_id = ${access.userId}
        AND attempt_result = ${a.attemptResult}
        AND corrects_id IS NOT DISTINCT FROM ${a.correctsId}::uuid
        AND created_at > now() - interval '15 seconds'
      LIMIT 1
    `));
    if (recent) return res.status(409).json({ error: "This call was just recorded. Refresh to see it." });

    const userEmail = (req.headers["x-user-email"] as string | undefined) || null;
    const [inserted] = rowsOf(await db.execute(sql`
      INSERT INTO application_verifications (
        application_id, verifier_id, verifier_email, verifier_role, attempted_at, channel, attempt_result,
        scores, total, red_flags, suggested_outcome, outcome, outcome_reason, notes, rubric_version,
        corrects_id, source
      ) VALUES (
        ${id}, ${access.userId}, ${userEmail}, ${access.role}, ${a.attemptedAt.toISOString()}::timestamptz AT TIME ZONE 'UTC',
        ${a.channel}, ${a.attemptResult},
        ${a.scores ? JSON.stringify(a.scores) : null}::jsonb, ${a.total},
        ${a.redFlags.length ? JSON.stringify(a.redFlags) : null}::jsonb,
        ${a.suggestedOutcome}, ${a.outcome}, ${a.outcomeReason}, ${a.notes}, ${RUBRIC.version},
        ${a.correctsId}::uuid, 'portal'
      )
      RETURNING ${attemptSelection}
    `));

    // "We tried to call you" SMS: new no-answer calls only (not corrections),
    // at most one a day per applicant. Never blocks or fails the response.
    if (a.attemptResult === "no_answer" && !a.correctsId) {
      try {
        const [target] = rowsOf(await db.execute(sql`
          SELECT id, first_name AS "firstName", phone FROM applications WHERE id = ${id}
        `));
        if (target) sendMissedCallSms(target, { actorId: access.userId, actorEmail: userEmail });
      } catch (smsErr: any) {
        console.error("[verification] Missed-call SMS lookup failed:", smsErr?.message || smsErr);
      }
    }

    return res.status(201).json({ attempt: presentAttempt(inserted, access) });
  } catch (err: any) {
    // idx_application_verifications_corrects: someone corrected this call at the same moment.
    if (err?.code === "23505") {
      return res.status(409).json({ error: "That call has already been corrected. Refresh to see the newer record." });
    }
    console.error("[verification] Record call error:", err?.message || err);
    return res.status(500).json({ error: "The call could not be saved. Please try again." });
  }
});

export default router;
