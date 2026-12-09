import { and, desc, eq, inArray, ne, notInArray, sql } from "drizzle-orm";
import { db } from "../index";
import { users, cohorts, cohortMembers, cohortReleases } from "../db/schema";
import { internalHeaders } from "../middleware/internalAuth";

// Cohort rules for approvals. Shared by POST /users/cohort-eligibility (checked
// by applications-service before it approves) and the application.approved
// consumer, so both always agree on the cohort and on who is blocked.
//
// No cohort names are involved: a cohort takes new people only while it is
// status "open", isActive, and its end date (if set) hasn't passed. To start a
// new cohort, create it as open and close the previous one.

export type CohortRef = { id: string; name: string };

type CohortRow = typeof cohorts.$inferSelect;

export function acceptsNewMembers(c: CohortRow, now = new Date()): boolean {
  return c.status === "open" && c.isActive && (!c.endDate || c.endDate > now);
}

// The cohort an approval will actually enrol into: the requested cohort if it
// still accepts people, otherwise the newest cohort that does. Null when no
// cohort is open.
export async function resolveTargetCohort(cohortId: string | null | undefined): Promise<CohortRef | null> {
  if (cohortId) {
    const [c] = await db.select().from(cohorts).where(eq(cohorts.id, cohortId)).limit(1);
    if (c && acceptsNewMembers(c)) return { id: c.id, name: c.name };
  }

  const openCohorts = await db
    .select()
    .from(cohorts)
    .where(and(eq(cohorts.status, "open"), eq(cohorts.isActive, true)))
    .orderBy(desc(cohorts.createdAt));

  const target = openCohorts.find((c) => acceptsNewMembers(c));
  return target ? { id: target.id, name: target.name } : null;
}

const LMS_SERVICE_URL = (process.env.LMS_SERVICE_URL || "http://localhost:3003").replace(/\/$/, "");

// Cohort ids this user has LMS records in (progress is seeded on enrolment, so
// this survives a revoke, which deletes cohort_members rows). Throws if the
// LMS can't answer.
async function lmsCohortHistory(userId: string, identityHeaders: Record<string, string>): Promise<string[]> {
  const res = await fetch(`${LMS_SERVICE_URL}/lms/progress/cohort-history`, {
    method: "POST",
    headers: { "Content-Type": "application/json", ...identityHeaders, ...internalHeaders() },
    body: JSON.stringify({ userId }),
    signal: AbortSignal.timeout(10_000),
  });
  if (!res.ok) throw new Error(`lms cohort-history returned ${res.status}`);
  const data = (await res.json()) as { cohortIds?: unknown };
  return Array.isArray(data.cohortIds) ? data.cohortIds.map(String) : [];
}

export type PreviousCohortOptions = {
  // Identity headers of the approving admin, forwarded to the LMS staff check.
  identityHeaders?: Record<string, string>;
  // true: an unreachable LMS is an error (the approval check fails safe).
  // false: log it and rely on cohort memberships alone (consumer backstop).
  requireLms: boolean;
};

// The approving admin's identity headers (set by the gateway), to forward to
// the LMS staff check.
export function identityHeadersFrom(req: { headers: Record<string, unknown> }): Record<string, string> {
  const out: Record<string, string> = {};
  for (const name of ["x-user-id", "x-user-email", "x-user-role"]) {
    const v = req.headers[name];
    if (typeof v === "string" && v) out[name] = v;
  }
  return out;
}

// People from an earlier cohort (finished or not) may not join a new one,
// unless an admin released them from that cohort (cohort_releases).
// Returns that earlier cohort if this email belongs to someone who is, or ever
// was, in a cohort other than the target — from cohort_members or LMS records.
export async function findPreviousCohort(
  email: string,
  targetCohortId: string | null,
  opts: PreviousCohortOptions,
): Promise<CohortRef | null> {
  const cleanEmail = email.trim().toLowerCase();
  const [user] = await db
    .select({ id: users.id })
    .from(users)
    .where(sql`LOWER(TRIM(${users.email})) = ${cleanEmail}`)
    .limit(1);
  if (!user) return null;
  return findPreviousCohortForUser(user.id, targetCohortId, opts);
}

export async function findPreviousCohortForUser(
  userId: string,
  targetCohortId: string | null,
  opts: PreviousCohortOptions,
): Promise<CohortRef | null> {
  const user = { id: userId };

  // Cohorts this person was released from don't count against them.
  const released = (
    await db.select({ id: cohortReleases.fromCohortId }).from(cohortReleases).where(eq(cohortReleases.userId, user.id))
  ).map((r) => r.id);

  const [membership] = await db
    .select({ id: cohorts.id, name: cohorts.name })
    .from(cohortMembers)
    .innerJoin(cohorts, eq(cohorts.id, cohortMembers.cohortId))
    .where(
      and(
        eq(cohortMembers.userId, user.id),
        targetCohortId ? ne(cohortMembers.cohortId, targetCohortId) : undefined,
        released.length ? notInArray(cohortMembers.cohortId, released) : undefined,
      ),
    )
    .limit(1);
  if (membership) return membership;

  let lmsCohortIds: string[] = [];
  try {
    lmsCohortIds = await lmsCohortHistory(user.id, opts.identityHeaders || {});
  } catch (err) {
    if (opts.requireLms) throw err;
    console.warn(`[user-service] LMS cohort history unavailable for ${user.id}; checked memberships only:`, err);
    return null;
  }

  const earlier = lmsCohortIds.filter((id) => id !== targetCohortId && !released.includes(id));
  if (earlier.length === 0) return null;

  const named = await db
    .select({ id: cohorts.id, name: cohorts.name })
    .from(cohorts)
    .where(inArray(cohorts.id, earlier))
    .limit(1);
  // A cohort that was since deleted still counts as an earlier cohort.
  return named[0] ?? { id: earlier[0], name: "an earlier cohort" };
}
