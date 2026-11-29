import { Request } from "express";
import { internalHeaders } from "../middleware/internalAuth";

// Asks user-service (which owns cohorts and memberships) whether an applicant
// may be approved, and into which cohort. See user-service
// POST /users/cohort-eligibility and utils/cohortRules.ts.

const USER_SERVICE_URL = (process.env.USER_SERVICE_URL || "http://localhost:3002").replace(/\/$/, "");

type CohortRef = { id: string; name: string };

export type CohortEligibility =
  | { ok: true; eligible: boolean; targetCohort: CohortRef | null; previousCohort: CohortRef | null }
  | { ok: false };

export async function checkCohortEligibility(
  req: Request,
  email: string,
  cohortId: string | null,
): Promise<CohortEligibility> {
  // Forward the approving admin's identity (set by the gateway) so user-service
  // applies its normal staff check.
  const identity: Record<string, string> = {};
  for (const name of ["x-user-id", "x-user-email", "x-user-role"]) {
    const v = req.headers[name];
    if (typeof v === "string" && v) identity[name] = v;
  }

  try {
    const res = await fetch(`${USER_SERVICE_URL}/users/cohort-eligibility`, {
      method: "POST",
      headers: { "Content-Type": "application/json", ...identity, ...internalHeaders() },
      body: JSON.stringify({ email, cohortId }),
      signal: AbortSignal.timeout(10_000),
    });
    if (!res.ok) {
      console.error(`[applications-service] cohort-eligibility check returned ${res.status}`);
      return { ok: false };
    }
    const data = (await res.json()) as any;
    return {
      ok: true,
      eligible: Boolean(data?.eligible),
      targetCohort: data?.targetCohort ?? null,
      previousCohort: data?.previousCohort ?? null,
    };
  } catch (err) {
    console.error("[applications-service] cohort-eligibility check failed:", err);
    return { ok: false };
  }
}
