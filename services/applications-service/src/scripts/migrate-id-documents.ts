// src/scripts/migrate-id-documents.ts
//
// One-off: move Government IDs from public Cloudinary URLs (or base64 in the
// row) into private storage (application_id_documents).
//
// Build first (npm run build), then:
//   npm run migrate:id-docs                              dry run: download + check, write nothing
//   npm run migrate:id-docs -- --apply                   move them; old URLs kept in id_document_migration_log
//   npm run migrate:id-docs -- --delete-from-cloudinary  delete moved files from Cloudinary
//
// --delete-from-cloudinary needs CLOUDINARY_CLOUD_NAME, CLOUDINARY_API_KEY and
// CLOUDINARY_API_SECRET in this service's .env. It only deletes files whose move
// succeeded. Nothing is deleted from Cloudinary by --apply.
//
// Undo --apply (before deleting from Cloudinary):
//   UPDATE applications a SET id_document_url = l.old_url, id_document_id = NULL
//   FROM id_document_migration_log l
//   WHERE l.application_id = a.id AND l.status = 'migrated';

import "dotenv/config";
import crypto from "crypto";
import axios from "axios";
import postgres from "postgres";
import { cleanIdDocument, IdDocumentError, idDocumentExt, MAX_ID_DOCUMENT_BYTES } from "../utils/idDocumentValidator";

const args = new Set(process.argv.slice(2));
const MODE = args.has("--delete-from-cloudinary") ? "delete" : args.has("--apply") ? "apply" : "dry-run";

const sql = postgres(process.env.DATABASE_URL!, { max: 2 });

type Row = { id: string; id_document_url: string };

async function ensureLogTable() {
  await sql.unsafe(`
    CREATE TABLE IF NOT EXISTS id_document_migration_log (
      id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      application_id UUID NOT NULL,
      old_url TEXT NOT NULL,
      document_id UUID,
      status VARCHAR(20) NOT NULL,
      error TEXT,
      migrated_at TIMESTAMP NOT NULL DEFAULT now(),
      cloudinary_deleted_at TIMESTAMP
    );
  `);
}

function describe(url: string): string {
  if (url.startsWith("data:")) return "base64";
  if (/^https?:\/\/res\.cloudinary\.com\//i.test(url)) return "cloudinary";
  if (/^https?:\/\//i.test(url)) return "other-url";
  return "unknown";
}

async function fetchBytes(url: string): Promise<Buffer> {
  if (url.startsWith("data:")) {
    const comma = url.indexOf(",");
    if (comma < 0) throw new IdDocumentError("Malformed data URI");
    return Buffer.from(url.slice(comma + 1), "base64");
  }
  if (!/^https:\/\/res\.cloudinary\.com\//i.test(url)) {
    // Never fetch arbitrary hosts that an applicant may have supplied.
    throw new IdDocumentError("Not a Cloudinary URL; left for manual review");
  }
  const res = await axios.get<ArrayBuffer>(url, {
    responseType: "arraybuffer",
    timeout: 20_000,
    maxContentLength: MAX_ID_DOCUMENT_BYTES + 1,
    maxRedirects: 0,
    validateStatus: (s) => s === 200,
  });
  return Buffer.from(res.data);
}

async function migrate(apply: boolean) {
  const rows = await sql<Row[]>`
    SELECT id, id_document_url FROM applications
    WHERE id_document_id IS NULL
      AND id_document_url IS NOT NULL AND id_document_url <> ''
    ORDER BY submitted_at ASC
  `;

  const kinds: Record<string, number> = {};
  for (const r of rows) kinds[describe(r.id_document_url)] = (kinds[describe(r.id_document_url)] || 0) + 1;
  console.log(`[${MODE}] ${rows.length} application(s) with an ID still outside private storage:`, kinds);

  let ok = 0;
  let failed = 0;
  for (const r of rows) {
    try {
      const raw = await fetchBytes(r.id_document_url);
      const clean = await cleanIdDocument(raw);
      if (!apply) {
        ok += 1;
        continue;
      }
      const sha256 = crypto.createHash("sha256").update(clean.data).digest("hex");
      await sql.begin(async (transaction) => {
        // postgres 3.4.8 types drop the tagged-template call signature from
        // TransactionSql; at runtime the transaction is callable like sql.
        const tx = transaction as unknown as postgres.Sql;
        const [doc] = await tx`
          INSERT INTO application_id_documents (application_id, data, mime_type, size_bytes, sha256, attached_at)
          VALUES (${r.id}, ${clean.data}, ${clean.mimeType}, ${clean.data.length}, ${sha256}, now())
          RETURNING id
        `;
        await tx`
          UPDATE applications
          SET id_document_id = ${doc.id},
              id_document_url = NULL,
              id_mime_type = ${clean.mimeType},
              id_filename = ${`id-document.${idDocumentExt(clean.mimeType)}`}
          WHERE id = ${r.id}
        `;
        await tx`
          INSERT INTO id_document_migration_log (application_id, old_url, document_id, status)
          VALUES (${r.id}, ${r.id_document_url}, ${doc.id}, 'migrated')
        `;
      });
      ok += 1;
    } catch (err: any) {
      failed += 1;
      const reason = err instanceof IdDocumentError ? err.message : err?.response?.status ? `HTTP ${err.response.status}` : err?.message || String(err);
      console.log(`  ✗ application ${r.id} (${describe(r.id_document_url)}): ${reason}`);
      if (apply) {
        await sql`
          INSERT INTO id_document_migration_log (application_id, old_url, status, error)
          VALUES (${r.id}, ${r.id_document_url}, 'failed', ${reason})
        `;
      }
    }
  }

  console.log(`[${MODE}] ${apply ? "moved" : "would move"}: ${ok}, failed: ${failed}`);
  if (!apply) console.log("Nothing was changed. Run with --apply to move them.");
  if (apply && failed) console.log("Failed rows were left as they were and are listed in id_document_migration_log (status = 'failed').");
}

// https://res.cloudinary.com/<cloud>/<resource_type>/<type>/[s--sig--/][transformations/]v123/<public_id>[.ext]
function parseCloudinaryUrl(url: string): { resourceType: string; type: string; publicId: string } | null {
  const m = /^https?:\/\/res\.cloudinary\.com\/[^/]+\/([^/]+)\/([^/]+)\/(.+)$/i.exec(url.split("?")[0]);
  if (!m) return null;
  const [, resourceType, type, rest] = m;
  let parts = rest.split("/").filter((p) => !/^s--[^/]+--$/.test(p));
  const vIdx = parts.findIndex((p) => /^v\d+$/.test(p));
  if (vIdx >= 0) parts = parts.slice(vIdx + 1);
  let publicId = decodeURIComponent(parts.join("/"));
  // Raw files keep their extension in the public id; images and videos do not.
  if (resourceType !== "raw") publicId = publicId.replace(/\.[a-z0-9]+$/i, "");
  return publicId ? { resourceType, type, publicId } : null;
}

async function deleteFromCloudinary() {
  const cloud = process.env.CLOUDINARY_CLOUD_NAME;
  const key = process.env.CLOUDINARY_API_KEY;
  const secret = process.env.CLOUDINARY_API_SECRET;
  if (!cloud || !key || !secret) {
    console.error("Set CLOUDINARY_CLOUD_NAME, CLOUDINARY_API_KEY and CLOUDINARY_API_SECRET in this service's .env first.");
    process.exit(1);
  }

  const rows = await sql<{ id: string; old_url: string }[]>`
    SELECT id, old_url FROM id_document_migration_log
    WHERE status = 'migrated' AND cloudinary_deleted_at IS NULL AND old_url ILIKE 'https://res.cloudinary.com/%'
  `;
  console.log(`[delete] ${rows.length} moved file(s) to delete from Cloudinary.`);

  // Group by resource type + delivery type; the API deletes up to 100 per call.
  const groups = new Map<string, { logId: string; publicId: string }[]>();
  for (const r of rows) {
    const parsed = parseCloudinaryUrl(r.old_url);
    if (!parsed) {
      console.log(`  ✗ log ${r.id}: could not read the Cloudinary URL; delete it by hand`);
      continue;
    }
    const k = `${parsed.resourceType}/${parsed.type}`;
    if (!groups.has(k)) groups.set(k, []);
    groups.get(k)!.push({ logId: r.id, publicId: parsed.publicId });
  }

  let deleted = 0;
  let notFound = 0;
  for (const [k, items] of groups) {
    const [resourceType, type] = k.split("/");
    for (let i = 0; i < items.length; i += 100) {
      const batch = items.slice(i, i + 100);
      const params = new URLSearchParams();
      batch.forEach((b) => params.append("public_ids[]", b.publicId));
      params.append("invalidate", "true");
      const res = await axios.delete(
        `https://api.cloudinary.com/v1_1/${cloud}/resources/${resourceType}/${type}?${params.toString()}`,
        { auth: { username: key, password: secret }, timeout: 30_000 }
      );
      const result: Record<string, string> = res.data?.deleted || {};
      for (const b of batch) {
        const outcome = result[b.publicId];
        if (outcome === "deleted" || outcome === "not_found") {
          if (outcome === "deleted") deleted += 1;
          else notFound += 1;
          await sql`UPDATE id_document_migration_log SET cloudinary_deleted_at = now() WHERE id = ${b.logId}`;
        } else {
          console.log(`  ✗ ${b.publicId}: ${outcome || "no result"}`);
        }
      }
    }
  }
  console.log(`[delete] deleted: ${deleted}, already gone: ${notFound}`);
}

async function main() {
  if (MODE !== "dry-run") await ensureLogTable();
  if (MODE === "delete") await deleteFromCloudinary();
  else await migrate(MODE === "apply");
}

main()
  .then(() => sql.end())
  .then(() => process.exit(0))
  .catch(async (err) => {
    console.error("Migration script failed:", err?.message || err);
    await sql.end().catch(() => {});
    process.exit(1);
  });
