// src/routes/cohortRelease.ts
//
//   POST /applications/cohort-release   { email, fromCohortId, reason }
//
// Called by user-service when an admin releases a member of a closed cohort
// (who took no part in it) for an interview for the open cohort
// (user-service routes/cohortReview.ts). Puts their application back to
// "shortlisted" with no cohort, so the verification team sees and interviews
// them; approval then goes through the normal admin approval.
//
// Admin only (the admin's identity is forwarded). The change is written to
// application_status_log in the same transaction. No events or messages are
// sent: their account stays as it is.
//
// Answers { result, applicationId }:
//   reset           the application was changed
//   already_open    it was already pending or shortlisted with no cohort
//   no_application  no application with that email

import { Router, Request, Response } from "express";
import { and, desc, eq, sql } from "drizzle-orm";
import { z } from "zod";
import { db } from "../index";
import { applications } from "../db/schema";
import { actorFrom, logStatusChanges } from "../utils/statusLog";

const router = Router();

const bodySchema = z.object({
  email: z.string().trim().toLowerCase().email().max(255),
  fromCohortId: z.string().uuid(),
  reason: z.string().trim().min(5).max(500),
});

router.post("/cohort-release", async (req: Request, res: Response) => {
  if (String(req.headers["x-user-role"] || "").toLowerCase() !== "admin") {
    return res.status(403).json({ error: "Only admins can reopen applications." });
  }
  const parsed = bodySchema.safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ error: "email, fromCohortId and reason are required." });
  const { email, fromCohortId, reason } = parsed.data;

  try {
    // Their application for the cohort they're released from, else their newest.
    const [app] = await db
      .select({ id: applications.id, status: applications.status, cohortId: applications.cohortId })
      .from(applications)
      .where(and(eq(applications.isDeleted, false), sql`LOWER(TRIM(${applications.email})) = ${email}`))
      .orderBy(sql`(${applications.cohortId} = ${fromCohortId}) DESC NULLS LAST`, desc(applications.submittedAt))
      .limit(1);
    if (!app) return res.json({ result: "no_application", applicationId: null });

    if ((app.status === "pending" || app.status === "shortlisted") && !app.cohortId) {
      return res.json({ result: "already_open", applicationId: app.id });
    }

    await db.transaction(async (tx) => {
      await tx
        .update(applications)
        .set({ status: "shortlisted", cohortId: null, updatedAt: new Date() })
        .where(eq(applications.id, app.id));
      await logStatusChanges(tx, [
        {
          applicationId: app.id,
          fromStatus: app.status,
          toStatus: "shortlisted",
          action: "status_change",
          source: "cohort_release",
          ...actorFrom(req),
          note: `Released from a closed cohort for interview: ${reason}`,
        },
      ]);
    });
    return res.json({ result: "reset", applicationId: app.id });
  } catch (err: any) {
    console.error("[cohort-release] error:", err?.message || err);
    return res.status(500).json({ error: "The application could not be reopened." });
  }
});

export default router;
