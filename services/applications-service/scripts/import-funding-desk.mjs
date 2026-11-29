#!/usr/bin/env node
// One-off import: copies the website's Funding Desk JSON files into the
// applications-service Postgres tables, which are now the source of truth.
//
//   cd services/applications-service
//   node scripts/import-funding-desk.mjs /path/to/oriyon-website/data --dry-run
//   node scripts/import-funding-desk.mjs /path/to/oriyon-website/data
//
// Point it at the data/ folder ON THE EC2 SERVER the website runs from: the
// old Next.js routes wrote to those files at runtime, so the copy in git may be
// out of date.
//
// Reads DATABASE_URL from the environment / .env (same as the service).
// Safe to run twice: rows whose id, slug or email already exists are skipped,
// never overwritten.

import "dotenv/config";
import fs from "node:fs/promises";
import path from "node:path";
import postgres from "postgres";

const args = process.argv.slice(2);
const dryRun = args.includes("--dry-run");
const dataDir = args.find((a) => !a.startsWith("--"));

if (!dataDir) {
  console.error("Usage: node scripts/import-funding-desk.mjs <path-to-website-data-dir> [--dry-run]");
  process.exit(1);
}
if (!process.env.DATABASE_URL) {
  console.error("DATABASE_URL is not set.");
  process.exit(1);
}

async function readJsonArray(file) {
  const full = path.join(dataDir, file);
  try {
    const parsed = JSON.parse(await fs.readFile(full, "utf-8"));
    if (!Array.isArray(parsed)) throw new Error("not a JSON array");
    return parsed;
  } catch (err) {
    if (err.code === "ENOENT") {
      console.warn(`- ${file}: not found, skipping`);
      return [];
    }
    throw new Error(`${file}: ${err.message}`);
  }
}

const ts = (v) => (v ? new Date(v) : null);
const int = (v) => (v === undefined || v === null || v === "" || !Number.isFinite(Number(v)) ? null : Math.round(Number(v)));

const sql = postgres(process.env.DATABASE_URL, { max: 1 });
const counts = {};
const bump = (table, key) => {
  counts[table] ??= { inserted: 0, skipped: 0 };
  counts[table][key]++;
};

async function insert(table, row, query) {
  // query is a thunk so a dry run never builds (or sends) the statement.
  if (dryRun) {
    bump(table, "inserted");
    return;
  }
  const result = await query();
  bump(table, result.count > 0 ? "inserted" : "skipped");
  if (result.count === 0) console.log(`  skipped existing ${table} ${row}`);
}

try {
  const opportunities = await readJsonArray("funding_opportunities.json");
  const auditLogs = await readJsonArray("funding_audit_logs.json");
  const subscribers = await readJsonArray("funding_subscribers.json");

  console.log(
    `${dryRun ? "[dry run] " : ""}Found ${opportunities.length} opportunities, ` +
      `${auditLogs.length} audit logs, ${subscribers.length} subscribers in ${dataDir}`,
  );

  await sql.begin(async (tx) => {
    for (const o of opportunities) {
      if (!o.id || !o.slug || !o.title || !o.officialApplicationUrl || !o.category) {
        console.warn(`  invalid opportunity (missing id/slug/title/url/category), skipping: ${o.id || o.title}`);
        bump("funding_opportunities", "skipped");
        continue;
      }
      await insert(
        "funding_opportunities",
        o.id,
        () => tx`
          INSERT INTO funding_opportunities (
            id, slug, title, summary, full_description, issuer, category, geography,
            eligible_countries, target_beneficiaries, currency, funding_min, funding_max,
            funding_amount_disclosed, funding_amount_notes, funding_type, eligibility_criteria,
            application_requirements, practical_next_steps, opening_date, closing_date,
            has_unknown_deadline, is_rolling_deadline, official_application_url, source_url,
            status, verified_by, verified_at, verification_notes, re_verification_due_date,
            created_by, updated_by, created_at, updated_at
          ) VALUES (
            ${o.id}, ${o.slug}, ${o.title}, ${o.summary || ""}, ${o.fullDescription || null},
            ${tx.json(o.issuer || {})}, ${o.category}, ${o.geography || null},
            ${tx.json(o.eligibleCountries || [])}, ${tx.json(o.targetBeneficiaries || [])},
            ${o.currency || "USD"}, ${int(o.fundingMin)}, ${int(o.fundingMax)},
            ${o.fundingAmountDisclosed !== false}, ${o.fundingAmountNotes || null}, ${o.fundingType || null},
            ${tx.json(o.eligibilityCriteria || [])}, ${tx.json(o.applicationRequirements || [])},
            ${tx.json(o.practicalNextSteps || [])}, ${o.openingDate || null}, ${o.closingDate || null},
            ${Boolean(o.hasUnknownDeadline)}, ${Boolean(o.isRollingDeadline)},
            ${o.officialApplicationUrl}, ${o.sourceUrl || o.officialApplicationUrl},
            ${o.status || "draft"}, ${o.verifiedBy || null}, ${ts(o.verifiedAt)},
            ${o.verificationNotes || null}, ${o.reVerificationDueDate || null},
            ${o.createdBy || null}, ${o.updatedBy || null},
            ${ts(o.createdAt) || new Date()}, ${ts(o.updatedAt) || new Date()}
          )
          ON CONFLICT DO NOTHING
        `,
      );
    }

    for (const l of auditLogs) {
      if (!l.id || !l.actorEmail || !l.action) {
        bump("funding_audit_logs", "skipped");
        continue;
      }
      await insert(
        "funding_audit_logs",
        l.id,
        () => tx`
          INSERT INTO funding_audit_logs (id, opportunity_id, actor_email, action, previous_status, new_status, notes, timestamp)
          VALUES (${l.id}, ${l.opportunityId || null}, ${l.actorEmail}, ${l.action},
                  ${l.previousStatus || null}, ${l.newStatus || null}, ${l.notes || null},
                  ${ts(l.timestamp) || new Date()})
          ON CONFLICT DO NOTHING
        `,
      );
    }

    for (const s of subscribers) {
      if (!s.id || !s.email) {
        bump("funding_subscribers", "skipped");
        continue;
      }
      await insert(
        "funding_subscribers",
        s.email,
        () => tx`
          INSERT INTO funding_subscribers (id, email, full_name, source, consented_at)
          VALUES (${s.id}, ${String(s.email).toLowerCase().trim()}, ${s.fullName || null},
                  ${(s.source || "Funding Desk Library").slice(0, 100)}, ${ts(s.consentedAt) || new Date()})
          ON CONFLICT DO NOTHING
        `,
      );
    }
  });

  console.log(dryRun ? "Dry run — nothing written. Would insert:" : "Done:");
  for (const [table, c] of Object.entries(counts)) {
    console.log(`  ${table}: ${c.inserted} ${dryRun ? "to insert" : "inserted"}, ${c.skipped} skipped`);
  }
} catch (err) {
  console.error("Import failed — nothing was written (transaction rolled back):", err.message);
  process.exitCode = 1;
} finally {
  await sql.end();
}
