// src/utils/verificationStatus.ts
//
// One definition of "where is this applicant in verification", used by the
// verifier list, the admin applications list filter and the CSV export.
//
// application_verifications is insert-only. A correction is a new row whose
// corrects_id points at the row it replaces; the replaced row stops counting.
// "Current" rows below are the ones nothing corrects.
//
//   not_called   no call recorded
//   reached      at least one current "reached" call
//   refused      not reached, and a current "refused" call
//   unreachable  not reached or refused, and at least N current no_answer /
//                wrong_number calls (N = rubric unreachableAfterFailedAttempts)
//   in_progress  anything else (e.g. rescheduled, or fewer than N failed calls)
//
// The outcome is the one on the latest current "reached" call.

import { sql, SQL } from "drizzle-orm";
import { applications } from "../db/schema";
import { RUBRIC } from "./verificationRubric";

export const VERIFICATION_STATES = ["not_called", "in_progress", "unreachable", "refused", "reached"] as const;
export const VERIFICATION_OUTCOMES = ["recommend", "waitlist", "decline", "escalate"] as const;
export const VERIFICATION_FILTERS = [...VERIFICATION_STATES, ...VERIFICATION_OUTCOMES] as const;
export type VerificationFilter = (typeof VERIFICATION_FILTERS)[number];

// Timestamps are stored as UTC wall time (timestamp without time zone, as
// Drizzle writes them). Raw queries return them without a zone, so format them
// as ISO UTC for the browser.
export const isoUtc = (column: SQL) => sql`to_char(${column}, 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')`;

// Rows of v for this applicant that no later row corrects.
const currentRows = (extra: SQL = sql``) => sql`
  FROM application_verifications v
  WHERE v.application_id = ${applications.id}
    AND NOT EXISTS (SELECT 1 FROM application_verifications c WHERE c.corrects_id = v.id)
    ${extra}`;

const latestFirst = sql`ORDER BY v.attempted_at DESC, v.created_at DESC LIMIT 1`;

export const verificationStateSql = sql<string>`(CASE
  WHEN NOT EXISTS (SELECT 1 ${currentRows()}) THEN 'not_called'
  WHEN EXISTS (SELECT 1 ${currentRows(sql`AND v.attempt_result = 'reached'`)}) THEN 'reached'
  WHEN EXISTS (SELECT 1 ${currentRows(sql`AND v.attempt_result = 'refused'`)}) THEN 'refused'
  WHEN (SELECT count(*) ${currentRows(sql`AND v.attempt_result IN ('no_answer', 'wrong_number')`)}) >= ${sql.raw(String(RUBRIC.unreachableAfterFailedAttempts))} THEN 'unreachable'
  ELSE 'in_progress' END)`;

const latestReached = (column: SQL) =>
  sql`(SELECT ${column} ${currentRows(sql`AND v.attempt_result = 'reached'`)} ${latestFirst})`;

export const verificationOutcomeSql = sql<string | null>`${latestReached(sql`v.outcome`)}`;
export const verificationTotalSql = sql<number | null>`${latestReached(sql`v.total`)}`;
export const verifiedAtSql = sql<string | null>`${latestReached(isoUtc(sql`v.attempted_at`))}`;

// Last call of any kind, for the "Last call" line.
export const lastCallAtSql = sql<string | null>`(SELECT ${isoUtc(sql`v.attempted_at`)} ${currentRows()} ${latestFirst})`;
export const lastCallResultSql = sql<string | null>`(SELECT v.attempt_result ${currentRows()} ${latestFirst})`;
export const callCountSql = sql<number>`(SELECT count(*)::int ${currentRows()})`;

export function parseVerificationFilter(raw: unknown): { ok: true; value: VerificationFilter | null } | { ok: false; error: string } {
  const s = String(raw ?? "").trim().toLowerCase();
  if (!s || s === "all") return { ok: true, value: null };
  if ((VERIFICATION_FILTERS as readonly string[]).includes(s)) return { ok: true, value: s as VerificationFilter };
  return { ok: false, error: `verification must be "all" or one of: ${VERIFICATION_FILTERS.join(", ")}.` };
}

export function verificationCondition(filter: VerificationFilter): SQL {
  if ((VERIFICATION_OUTCOMES as readonly string[]).includes(filter)) {
    return sql`${verificationOutcomeSql} = ${filter}`;
  }
  return sql`${verificationStateSql} = ${filter}`;
}
