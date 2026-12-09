// src/utils/verificationScope.ts
//
// Which applicants verifiers see, from config/verification-scope.json:
// their own state, the listed statuses, and nobody from an excluded cohort
// (Cohort 1). "From Cohort 1" means either the application is in that cohort,
// or the applicant's email belongs to a member of it (people added to the
// cohort without an application, or Cohort 1 members who applied again).
//
// Cohort membership lives in user-service, so the member emails are fetched
// from there (POST /users/cohort-member-emails) and kept for a few minutes.
// The list never leaves this service. If it can't be fetched and nothing is
// cached, verifier requests are refused rather than shown unfiltered.

import { Request } from "express";
import { z } from "zod";
import configFile from "../config/verification-scope.json";
import { internalHeaders } from "../middleware/internalAuth";

const STATUS = z.enum(["pending", "shortlisted", "approved", "rejection_review", "rejected", "archived"]);

const configSchema = z
  .object({
    version: z.string().min(1),
    verifierStatuses: z.array(STATUS).min(1),
    defaultVerifierStatus: STATUS,
    excludedCohorts: z.array(z.object({ id: z.string().uuid(), name: z.string().min(1) })),
    memberListCacheMinutes: z.number().int().min(1).max(120),
  })
  .refine((c) => c.verifierStatuses.includes(c.defaultVerifierStatus), "defaultVerifierStatus must be one of verifierStatuses");

export const SCOPE = (() => {
  const parsed = configSchema.safeParse(configFile);
  if (!parsed.success) throw new Error(`[verification] config/verification-scope.json is invalid: ${parsed.error.message}`);
  return parsed.data;
})();

export type VerifierStatus = z.infer<typeof STATUS>;
export const EXCLUDED_COHORT_IDS = SCOPE.excludedCohorts.map((c) => c.id);

const USER_SERVICE_URL = (process.env.USER_SERVICE_URL || "http://localhost:3002").replace(/\/$/, "");

let cache: { emails: string[]; at: number } | null = null;
let inFlight: Promise<string[] | null> | null = null;

async function fetchMemberEmails(req: Request): Promise<string[] | null> {
  // Forward the caller's identity so user-service applies its role check.
  const identity: Record<string, string> = {};
  for (const name of ["x-user-id", "x-user-email", "x-user-role"]) {
    const v = req.headers[name];
    if (typeof v === "string" && v) identity[name] = v;
  }
  try {
    const res = await fetch(`${USER_SERVICE_URL}/users/cohort-member-emails`, {
      method: "POST",
      headers: { "Content-Type": "application/json", ...identity, ...internalHeaders() },
      body: JSON.stringify({ cohortIds: EXCLUDED_COHORT_IDS }),
      signal: AbortSignal.timeout(10_000),
    });
    if (!res.ok) {
      console.error(`[verification] cohort member list returned ${res.status}`);
      return null;
    }
    const data = (await res.json()) as any;
    if (!Array.isArray(data?.emails)) return null;
    return data.emails
      .filter((e: unknown): e is string => typeof e === "string")
      .map((e: string) => e.trim().toLowerCase())
      .filter(Boolean);
  } catch (err: any) {
    console.error("[verification] cohort member list failed:", err?.message || err);
    return null;
  }
}

// Emails of excluded-cohort members (lower-case). Null when the list can't be
// loaded and there is no recent copy: the caller must refuse the request.
export async function excludedMemberEmails(req: Request): Promise<string[] | null> {
  if (EXCLUDED_COHORT_IDS.length === 0) return [];
  const fresh = cache && Date.now() - cache.at < SCOPE.memberListCacheMinutes * 60000;
  if (fresh) return cache!.emails;

  if (!inFlight) {
    inFlight = fetchMemberEmails(req).finally(() => {
      inFlight = null;
    });
  }
  const emails = await inFlight;
  if (emails) {
    cache = { emails, at: Date.now() };
    return emails;
  }
  // A copy up to an hour old is better than refusing everyone.
  if (cache && Date.now() - cache.at < 60 * 60000) return cache.emails;
  return null;
}
