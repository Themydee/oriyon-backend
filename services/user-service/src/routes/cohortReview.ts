// src/routes/cohortReview.ts
//
// Second chance for members of a closed cohort who took no part in it.
//
//   GET  /cohort-review?cohortId=     admin: the cohort's members (and anyone
//                                     released from it) with what each did in
//                                     the LMS, so admins can spot "no activity",
//                                     and their last sign-in (auth-service)
//   POST /cohort-review/releases      admin: release people for an interview
//        { cohortId, userIds, reason }   for the open cohort
//
// A release (cohort_releases) is only possible for a closed cohort and only
// for someone with no LMS activity in it (no lessons completed, quiz
// attempts, exams, practical or week-12 check-ins). It:
//   1. records who released whom, when and why (never deleted);
//   2. ends their membership of that cohort, so the portal stops showing it
//      (the enrolment date is kept on the release record);
//   3. lets the cohort rules (utils/cohortRules.ts) ignore that cohort, so they
//      can be approved into the open one, never back into the closed one;
//   4. asks applications-service to put their application back to
//      "shortlisted" with no cohort, so verifiers can interview them.
// Releasing someone again only retries step 4.

import { Router, Request, Response } from "express";
import { and, eq, sql } from "drizzle-orm";
import { z } from "zod";
import { db } from "../index";
import { cohorts, cohortMembers, cohortReleases, users } from "../db/schema";
import { internalHeaders } from "../middleware/internalAuth";
import { acceptsNewMembers, identityHeadersFrom } from "../utils/cohortRules";

const router = Router();

const LMS_SERVICE_URL = (process.env.LMS_SERVICE_URL || "http://localhost:3003").replace(/\/$/, "");
const APPLICATIONS_SERVICE_URL = (process.env.APPLICATIONS_SERVICE_URL || "http://localhost:3004").replace(/\/$/, "");
const AUTH_SERVICE_URL = (process.env.AUTH_SERVICE_URL || "http://localhost:3001").replace(/\/$/, "");

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

type Activity = { lessons: number; quizzes: number; exams: number; practicals: number; week12: number; lastActivityAt: string | null };

function isFullAdmin(req: Request): boolean {
  return String(req.headers["x-user-role"] || "").toLowerCase() === "admin";
}

function noActivity(a: Activity): boolean {
  return a.lessons + a.quizzes + a.exams + a.practicals + a.week12 === 0;
}

// LMS activity for these people in this cohort. Null if the LMS can't answer.
async function cohortActivity(req: Request, cohortId: string, userIds: string[]): Promise<Record<string, Activity> | null> {
  if (userIds.length === 0) return {};
  try {
    const res = await fetch(`${LMS_SERVICE_URL}/lms/progress/cohort-activity`, {
      method: "POST",
      headers: { "Content-Type": "application/json", ...identityHeadersFrom(req), ...internalHeaders() },
      body: JSON.stringify({ cohortId, userIds }),
      signal: AbortSignal.timeout(15_000),
    });
    if (!res.ok) {
      console.error(`[cohort-review] LMS cohort-activity returned ${res.status}`);
      return null;
    }
    const data = (await res.json()) as { activity?: Record<string, Activity> };
    return data.activity && typeof data.activity === "object" ? data.activity : null;
  } catch (err) {
    console.error("[cohort-review] LMS cohort-activity failed:", err);
    return null;
  }
}

// Last completed sign-in per person (auth-service). Null if auth can't answer.
// Shown only; releases don't depend on it.
async function lastSignIns(req: Request, userIds: string[]): Promise<Record<string, string | null> | null> {
  if (userIds.length === 0) return {};
  try {
    const res = await fetch(`${AUTH_SERVICE_URL}/auth/internal/last-sign-ins`, {
      method: "POST",
      headers: { "Content-Type": "application/json", ...identityHeadersFrom(req), ...internalHeaders() },
      body: JSON.stringify({ userIds }),
      signal: AbortSignal.timeout(10_000),
    });
    if (!res.ok) {
      console.error(`[cohort-review] auth last-sign-ins returned ${res.status}`);
      return null;
    }
    const data = (await res.json()) as { lastSignIns?: Record<string, string | null> };
    return data.lastSignIns && typeof data.lastSignIns === "object" ? data.lastSignIns : null;
  } catch (err) {
    console.error("[cohort-review] auth last-sign-ins failed:", err);
    return null;
  }
}

router.get("/", async (req: Request, res: Response) => {
  if (!isFullAdmin(req)) return res.status(403).json({ error: "Only admins can review cohorts." });
  const cohortId = String(req.query.cohortId || "");
  if (!UUID.test(cohortId)) return res.status(400).json({ error: "Choose a cohort." });

  try {
    const [cohort] = await db.select().from(cohorts).where(eq(cohorts.id, cohortId)).limit(1);
    if (!cohort) return res.status(404).json({ error: "Cohort not found." });

    const members = await db
      .select({
        userId: users.id,
        firstName: users.firstName,
        lastName: users.lastName,
        email: users.email,
        phone: users.phone,
        enrolledAt: cohortMembers.enrolledAt,
      })
      .from(cohortMembers)
      .innerJoin(users, eq(users.id, cohortMembers.userId))
      .where(eq(cohortMembers.cohortId, cohortId));

    const releases = await db
      .select({
        id: cohortReleases.id,
        userId: cohortReleases.userId,
        reason: cohortReleases.reason,
        releasedByEmail: cohortReleases.releasedByEmail,
        createdAt: cohortReleases.createdAt,
        membershipEnrolledAt: cohortReleases.membershipEnrolledAt,
        applicationResult: cohortReleases.applicationResult,
        firstName: users.firstName,
        lastName: users.lastName,
        email: users.email,
        phone: users.phone,
      })
      .from(cohortReleases)
      .innerJoin(users, eq(users.id, cohortReleases.userId))
      .where(eq(cohortReleases.fromCohortId, cohortId));

    const byUser = new Map<string, any>();
    for (const m of members) {
      byUser.set(m.userId, {
        userId: m.userId,
        name: `${m.firstName ?? ""} ${m.lastName ?? ""}`.trim() || m.email,
        email: m.email,
        phone: m.phone,
        enrolledAt: m.enrolledAt,
        release: null,
      });
    }
    for (const r of releases) {
      const row = byUser.get(r.userId) ?? {
        userId: r.userId,
        name: `${r.firstName ?? ""} ${r.lastName ?? ""}`.trim() || r.email,
        email: r.email,
        phone: r.phone,
        enrolledAt: r.membershipEnrolledAt,
      };
      row.release = {
        id: r.id,
        reason: r.reason,
        releasedBy: r.releasedByEmail,
        releasedAt: r.createdAt,
        applicationResult: r.applicationResult,
      };
      byUser.set(r.userId, row);
    }

    const rows = [...byUser.values()];
    const ids = rows.map((r) => r.userId);
    const [activity, signIns] = await Promise.all([cohortActivity(req, cohortId, ids), lastSignIns(req, ids)]);
    for (const r of rows) {
      const a = activity?.[r.userId] ?? null;
      r.activity = a;
      r.noActivity = a ? noActivity(a) : null;
      r.lastSignInAt = signIns ? signIns[r.userId] ?? null : null;
    }
    rows.sort((a, b) => String(a.name).localeCompare(String(b.name)));

    res.set("Cache-Control", "no-store");
    return res.json({
      cohort: { id: cohort.id, name: cohort.name, status: cohort.status, acceptsNewMembers: acceptsNewMembers(cohort) },
      activityAvailable: activity !== null,
      signInAvailable: signIns !== null,
      rows,
    });
  } catch (err) {
    console.error("GET /cohort-review error:", err);
    return res.status(500).json({ error: "Failed to load the cohort review." });
  }
});

const releaseSchema = z.object({
  cohortId: z.string().uuid(),
  userIds: z.array(z.string().uuid()).min(1).max(50),
  reason: z.string().trim().min(5).max(500),
});

type ApplicationResult = "reset" | "already_open" | "no_application" | "failed";

// Asks applications-service to reopen this person's application for an interview.
async function reopenApplication(
  req: Request,
  email: string,
  fromCohortId: string,
  reason: string
): Promise<{ result: ApplicationResult; applicationId: string | null }> {
  try {
    const res = await fetch(`${APPLICATIONS_SERVICE_URL}/applications/cohort-release`, {
      method: "POST",
      headers: { "Content-Type": "application/json", ...identityHeadersFrom(req), ...internalHeaders() },
      body: JSON.stringify({ email, fromCohortId, reason }),
      signal: AbortSignal.timeout(10_000),
    });
    if (!res.ok) {
      console.error(`[cohort-review] applications cohort-release returned ${res.status}`);
      return { result: "failed", applicationId: null };
    }
    const data = (await res.json()) as { result?: string; applicationId?: string | null };
    const result = (["reset", "already_open", "no_application"] as const).find((r) => r === data.result) ?? "failed";
    return { result, applicationId: data.applicationId ?? null };
  } catch (err) {
    console.error("[cohort-review] applications cohort-release failed:", err);
    return { result: "failed", applicationId: null };
  }
}

router.post("/releases", async (req: Request, res: Response) => {
  if (!isFullAdmin(req)) return res.status(403).json({ error: "Only admins can release cohort members." });
  const parsed = releaseSchema.safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ error: "Choose people to release and give a reason (at least 5 characters)." });
  const { cohortId, reason } = parsed.data;
  const userIds = Array.from(new Set(parsed.data.userIds));
  const actorId = (req.headers["x-user-id"] as string | undefined) || null;
  const actorEmail = (req.headers["x-user-email"] as string | undefined) || null;

  try {
    const [cohort] = await db.select().from(cohorts).where(eq(cohorts.id, cohortId)).limit(1);
    if (!cohort) return res.status(404).json({ error: "Cohort not found." });
    if (acceptsNewMembers(cohort)) {
      return res.status(400).json({ error: "People can only be released from a closed cohort." });
    }

    // Only people who did nothing in the cohort. If the LMS can't say, nobody is released.
    const activity = await cohortActivity(req, cohortId, userIds);
    if (!activity) return res.status(503).json({ error: "LMS activity can't be checked right now, so nobody was released. Try again shortly." });

    const results: { userId: string; status: string; application?: ApplicationResult }[] = [];
    for (const userId of userIds) {
      const [user] = await db.select({ id: users.id, email: users.email }).from(users).where(eq(users.id, userId)).limit(1);
      if (!user) {
        results.push({ userId, status: "not_found" });
        continue;
      }

      const [existing] = await db
        .select({ id: cohortReleases.id })
        .from(cohortReleases)
        .where(and(eq(cohortReleases.userId, userId), eq(cohortReleases.fromCohortId, cohortId)))
        .limit(1);

      let releaseId = existing?.id ?? null;
      if (!releaseId) {
        const a = activity[userId];
        if (!a || !noActivity(a)) {
          results.push({ userId, status: "has_activity" });
          continue;
        }
        const [membership] = await db
          .select({ id: cohortMembers.id, enrolledAt: cohortMembers.enrolledAt })
          .from(cohortMembers)
          .where(and(eq(cohortMembers.userId, userId), eq(cohortMembers.cohortId, cohortId)))
          .limit(1);
        if (!membership) {
          results.push({ userId, status: "not_member" });
          continue;
        }
        releaseId = await db.transaction(async (tx) => {
          const [row] = await tx
            .insert(cohortReleases)
            .values({
              userId,
              fromCohortId: cohortId,
              reason,
              membershipEnrolledAt: membership.enrolledAt,
              releasedById: actorId,
              releasedByEmail: actorEmail,
            })
            .onConflictDoNothing()
            .returning({ id: cohortReleases.id });
          // The portal shows the first cohort membership; removing this one
          // ends their access to the closed cohort. The release keeps the date.
          await tx.delete(cohortMembers).where(eq(cohortMembers.id, membership.id));
          return row?.id ?? null;
        });
        if (!releaseId) {
          // Released at the same moment by someone else.
          const [again] = await db
            .select({ id: cohortReleases.id })
            .from(cohortReleases)
            .where(and(eq(cohortReleases.userId, userId), eq(cohortReleases.fromCohortId, cohortId)))
            .limit(1);
          releaseId = again?.id ?? null;
        }
      }

      const app = await reopenApplication(req, user.email, cohortId, reason);
      if (releaseId) {
        await db
          .update(cohortReleases)
          .set({ applicationResult: app.result, applicationId: app.applicationId, applicationCheckedAt: new Date() })
          .where(eq(cohortReleases.id, releaseId));
      }
      results.push({ userId, status: existing ? "already_released" : "released", application: app.result });
    }

    return res.json({ results });
  } catch (err) {
    console.error("POST /cohort-review/releases error:", err);
    return res.status(500).json({ error: "The release could not be completed. Nothing more was changed after the error; try again." });
  }
});

export default router;
