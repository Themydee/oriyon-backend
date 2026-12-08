// src/scripts/backfill-shortlist-reasons.ts
//
// One-off: record the auto-shortlist score and reasons (utils/shortlistRules.ts)
// for applications that don't have them yet. NEVER changes status: it only
// writes shortlist_score, shortlist_reasons and shortlist_evaluated_at.
//
// Build first (npm run build), then:
//   npm run backfill:shortlist-reasons              dry run: prints counts, writes nothing
//   npm run backfill:shortlist-reasons -- --apply   saves the reasons
//
// Reasons are worked out with TODAY's rules (source "backfill"). For older
// applications this is a re-check and may differ from the rules that applied
// when they were submitted.
//
// Undo --apply:
//   UPDATE applications SET shortlist_score = NULL, shortlist_reasons = NULL, shortlist_evaluated_at = NULL
//   WHERE shortlist_reasons->>'source' = 'backfill';

import "dotenv/config";
import postgres from "postgres";
import { evaluateShortlist, parseJsonArray, RULES_VERSION, ShortlistResult } from "../utils/shortlistRules";

const APPLY = process.argv.slice(2).includes("--apply");
const BATCH_SIZE = 500;

const sql = postgres(process.env.DATABASE_URL!, { max: 2 });

type Row = {
  id: string;
  status: string;
  age: string | null;
  address: string | null;
  why_join: string | null;
  dependants_detail: string | null;
  is_breadwinner: string | null;
  has_dependants: string | null;
  field_of_study: string | null;
  education_level: string | null;
  devices: string | null;
  is_digitally_literate: string | null;
  internet_usage: string | null;
  owns_goat_farm: string | null;
  has_goat_experience: string | null;
  goat_experience_rating: string | null;
  committed_full_training: string | null;
  declaration_confirmed: boolean | null;
  is_coop: string | null;
  is_community_member: string | null;
};

function evaluate(row: Row): ShortlistResult {
  return evaluateShortlist(
    {
      age: row.age,
      address: row.address,
      whyJoin: row.why_join,
      dependantsDetail: row.dependants_detail,
      isBreadwinner: row.is_breadwinner,
      hasDependants: row.has_dependants,
      fieldOfStudy: row.field_of_study,
      educationLevel: row.education_level,
      devices: parseJsonArray(row.devices),
      isDigitallyLiterate: row.is_digitally_literate,
      internetUsage: row.internet_usage,
      ownsGoatFarm: row.owns_goat_farm,
      hasGoatExperience: row.has_goat_experience,
      goatExperienceRating: row.goat_experience_rating,
      committedFullTraining: row.committed_full_training,
      declarationConfirmed: row.declaration_confirmed,
      isCoop: row.is_coop,
      isCommunityMember: row.is_community_member,
    },
    "backfill"
  );
}

async function main() {
  console.log(`[backfill-shortlist-reasons] ${APPLY ? "APPLY" : "DRY RUN"}, rules ${RULES_VERSION}`);

  const statusBefore = await sql`
    SELECT status, count(*)::int AS n FROM applications WHERE is_deleted = false GROUP BY status ORDER BY status
  `;

  // counts[status] = { passed, failed }
  const counts: Record<string, { passed: number; failed: number }> = {};
  let processed = 0;
  let lastId: string | null = null;

  for (;;) {
    const rows: Row[] = await sql<Row[]>`
      SELECT id, status, age, address, why_join, dependants_detail, is_breadwinner, has_dependants,
             field_of_study, education_level, devices, is_digitally_literate, internet_usage,
             owns_goat_farm, has_goat_experience, goat_experience_rating, committed_full_training,
             declaration_confirmed, is_coop, is_community_member
      FROM applications
      WHERE is_deleted = false
        AND shortlist_evaluated_at IS NULL
        ${lastId ? sql`AND id > ${lastId}` : sql``}
      ORDER BY id
      LIMIT ${BATCH_SIZE}
    `;
    if (rows.length === 0) break;

    for (const row of rows) {
      const result = evaluate(row);
      const c = (counts[row.status] ??= { passed: 0, failed: 0 });
      if (result.passed) c.passed++;
      else c.failed++;

      if (APPLY) {
        await sql`
          UPDATE applications
          SET shortlist_score = ${result.score},
              shortlist_reasons = ${sql.json(result as any)},
              shortlist_evaluated_at = now()
          WHERE id = ${row.id} AND shortlist_evaluated_at IS NULL
        `;
      }
    }

    processed += rows.length;
    lastId = rows[rows.length - 1].id;
    console.log(`  ...${processed} checked`);
  }

  console.log("\nRows without a record, by status (passes today's rules / fails):");
  for (const [status, c] of Object.entries(counts).sort()) {
    console.log(`  ${status.padEnd(18)} passes ${String(c.passed).padStart(5)}   fails ${String(c.failed).padStart(5)}`);
  }
  const shortlistedFailing = counts.shortlisted?.failed ?? 0;
  const pendingPassing = counts.pending?.passed ?? 0;
  console.log(`\nShortlisted but failing today's rules (shortlisted by hand or under older rules): ${shortlistedFailing}`);
  console.log(`Pending but passing today's rules (the 10-minute check may shortlist these unless an admin has touched them): ${pendingPassing}`);

  const statusAfter = await sql`
    SELECT status, count(*)::int AS n FROM applications WHERE is_deleted = false GROUP BY status ORDER BY status
  `;
  const same = JSON.stringify(statusBefore) === JSON.stringify(statusAfter);
  console.log(`\nStatus counts unchanged by this script: ${same ? "yes" : "NO (another process changed statuses meanwhile; re-check)"}`);
  console.log(APPLY ? `Saved reasons for ${processed} application(s).` : "Dry run: nothing was written. Add --apply to save.");
}

main()
  .catch((err) => {
    console.error("[backfill-shortlist-reasons] failed:", err?.message || err);
    process.exitCode = 1;
  })
  .finally(() => sql.end());
