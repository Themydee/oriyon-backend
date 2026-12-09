// src/utils/verificationRubric.ts
//
// The scoring rules for verification calls come from
// src/config/verification-rubric.json (business values: Oriyon decides them,
// code doesn't). This module checks that file once at start-up, and checks
// each recorded call against it.
//
// The scorecard (call script, 7 Dec 2026): each area has its own maximum
// (travel 25, truth 20, ...), the total is out of the sum of those maximums.
// Suggested outcome:
//   any red flag                          -> escalate (scoring may stop early)
//   total in a band (70+, 55+, 0+)        -> that band's outcome
//   a minimum not met (travel under 10)   -> the band's outcome can't be used;
//                                            the next band down is suggested
// A verifier may pick a different outcome, with a reason. "Escalate" is always
// allowed without one. "Withdrawn" (no consent) is recorded without scores.
//
// While "confirmed" is false, no suggested outcome is worked out or stored.

import { z } from "zod";
import rubricFile from "../config/verification-rubric.json";

export const ATTEMPT_RESULTS = ["reached", "no_answer", "wrong_number", "rescheduled", "refused"] as const;
export type AttemptResult = (typeof ATTEMPT_RESULTS)[number];

export const OUTCOME_IDS = ["recommend", "waitlist", "conditional", "decline", "escalate", "withdrawn"] as const;
export type Outcome = (typeof OUTCOME_IDS)[number];

export const DIGITAL_TASK_RESULTS = ["unaided", "with_help", "could_not", "not_done"] as const;
export type DigitalTaskResult = (typeof DIGITAL_TASK_RESULTS)[number];

const idSchema = z.string().regex(/^[a-z0-9_]{1,50}$/);
const outcomeSchema = z.enum(OUTCOME_IDS);

const rubricSchema = z
  .object({
    version: z.string().min(1).max(50),
    confirmed: z.boolean(),
    criteria: z
      .array(
        z.object({
          id: idSchema,
          label: z.string().min(1),
          section: z.string().default(""),
          maxPoints: z.number().int().min(1).max(100),
          full: z.string().default(""),
          half: z.string().default(""),
          zero: z.string().default(""),
        })
      )
      .min(1),
    // Highest band first; the last band must start at 0.
    bands: z
      .array(z.object({ min: z.number().int().min(0), suggest: outcomeSchema, alsoAccept: z.array(outcomeSchema).default([]) }))
      .min(1),
    minimums: z
      .array(z.object({ criterion: idSchema, min: z.number().int().min(0), blocks: outcomeSchema }))
      .default([]),
    redFlags: z.array(
      z.object({
        id: idSchema,
        label: z.string().min(1),
        record: z.string().default(""),
        forces: z.enum(["escalate", "decline"]).nullable().default(null),
      })
    ),
    outcomes: z
      .array(
        z.object({
          id: outcomeSchema,
          label: z.string().min(1),
          // When set, a reason is always required for this outcome (e.g. the condition).
          reasonLabel: z.string().optional(),
          // Recorded without scores (e.g. withdrawn: no consent).
          noScores: z.boolean().default(false),
        })
      )
      .min(1),
    digitalTaskResults: z.array(z.object({ id: z.enum(DIGITAL_TASK_RESULTS), label: z.string().min(1) })).min(1),
    maxFareNgn: z.number().int().min(1),
    channels: z.array(z.object({ id: idSchema, label: z.string().min(1) })).min(1),
    unreachableAfterFailedAttempts: z.number().int().min(1),
  })
  .refine((r) => new Set(r.criteria.map((c) => c.id)).size === r.criteria.length, "criteria ids must be unique")
  .refine((r) => new Set(r.redFlags.map((f) => f.id)).size === r.redFlags.length, "redFlags ids must be unique")
  .refine((r) => r.bands.every((b, i) => i === 0 || b.min < r.bands[i - 1].min), "bands must go from the highest min to the lowest")
  .refine((r) => r.bands[r.bands.length - 1].min === 0, "the last band must have min 0")
  .refine((r) => r.minimums.every((m) => r.criteria.some((c) => c.id === m.criterion && m.min <= c.maxPoints)), "minimums must name a criterion and fit its maxPoints")
  .refine(
    (r) => r.bands.every((b) => [b.suggest, ...b.alsoAccept].every((o) => r.outcomes.some((x) => x.id === o))),
    "every band outcome must be listed in outcomes"
  );

export type Rubric = z.infer<typeof rubricSchema>;

// Fails at start-up with a clear message if the config file is wrong.
export const RUBRIC: Rubric = (() => {
  const parsed = rubricSchema.safeParse(rubricFile);
  if (!parsed.success) {
    throw new Error(`[verification] config/verification-rubric.json is invalid: ${parsed.error.message}`);
  }
  return parsed.data;
})();

export const MAX_TOTAL = RUBRIC.criteria.reduce((sum, c) => sum + c.maxPoints, 0);

export function computeTotal(scores: Record<string, number>): number {
  return RUBRIC.criteria.reduce((sum, c) => sum + (scores[c.id] ?? 0), 0);
}

// Outcomes ruled out by a minimum (e.g. travel under 10 can't be Recommend).
// These can't be chosen at all, even with a reason. Works on partial scores:
// an unscored area counts as not meeting its minimum only once scored.
export function blockedOutcomes(scores: Record<string, number>): Set<Outcome> {
  return new Set(
    RUBRIC.minimums.filter((m) => scores[m.criterion] !== undefined && scores[m.criterion] < m.min).map((m) => m.blocks)
  );
}

// The suggested outcome and the outcomes that count as agreeing with it.
// Null while the rubric is unconfirmed. Scores must be complete unless a red
// flag decides the outcome.
export function suggestOutcome(
  scores: Record<string, number> | null,
  redFlags: string[]
): { suggest: Outcome; accept: Outcome[] } | null {
  if (!RUBRIC.confirmed) return null;

  const forced = RUBRIC.redFlags.filter((f) => redFlags.includes(f.id) && f.forces).map((f) => f.forces);
  if (forced.includes("decline")) return { suggest: "decline", accept: ["decline"] };
  if (forced.includes("escalate")) return { suggest: "escalate", accept: ["escalate"] };
  if (!scores) return null;

  const total = computeTotal(scores);
  const blocked = blockedOutcomes(scores);
  for (const band of RUBRIC.bands) {
    if (total < band.min || blocked.has(band.suggest)) continue;
    return { suggest: band.suggest, accept: [band.suggest, ...band.alsoAccept.filter((o) => !blocked.has(o))] };
  }
  return null;
}

const MAX_BACKDATE_DAYS = 30;

const attemptSchema = z.object({
  channel: z.string(),
  attemptResult: z.enum(ATTEMPT_RESULTS),
  attemptedAt: z.string().datetime({ offset: true }).optional(),
  scores: z.record(z.string(), z.number().int()).optional(),
  redFlags: z.array(z.string()).max(50).optional(),
  outcome: z.string().optional(),
  outcomeReason: z.string().max(1000).optional(),
  notes: z.string().max(2000).optional(),
  fareNgn: z.number().int().optional(),
  digitalTask: z.string().optional(),
  phoneTestId: z.string().uuid().optional(),
  correctsId: z.string().uuid().optional(),
});

export interface ValidAttempt {
  channel: string;
  attemptResult: AttemptResult;
  attemptedAt: Date;
  scores: Record<string, number> | null;
  total: number | null;
  redFlags: string[];
  suggestedOutcome: Outcome | null;
  outcome: Outcome | null;
  outcomeReason: string | null;
  notes: string | null;
  fareNgn: number | null;
  digitalTask: DigitalTaskResult | null;
  phoneTestId: string | null;
  correctsId: string | null;
}

type Result = { ok: true; value: ValidAttempt } | { ok: false; error: string };

// Checks one recorded call. Totals and suggestions are worked out here; values
// for them sent by the browser are never used.
export function validateAttempt(body: unknown): Result {
  const parsed = attemptSchema.safeParse(body);
  if (!parsed.success) return { ok: false, error: "Invalid call record: " + parsed.error.issues.map((i) => i.path.join(".") || i.message).join(", ") };
  const b = parsed.data;

  if (!RUBRIC.channels.some((c) => c.id === b.channel)) return { ok: false, error: "Unknown call channel." };

  let attemptedAt = new Date();
  if (b.attemptedAt) {
    attemptedAt = new Date(b.attemptedAt);
    const now = Date.now();
    if (attemptedAt.getTime() > now + 5 * 60 * 1000) return { ok: false, error: "The call time can't be in the future." };
    if (attemptedAt.getTime() < now - MAX_BACKDATE_DAYS * 86400000) {
      return { ok: false, error: `The call time can't be more than ${MAX_BACKDATE_DAYS} days ago.` };
    }
  }

  const notes = b.notes?.trim() || null;
  const outcomeReason = b.outcomeReason?.trim() || null;
  const base = { channel: b.channel, attemptedAt, notes, correctsId: b.correctsId ?? null };

  if (b.attemptResult !== "reached") {
    const hasScoring =
      (b.scores && Object.keys(b.scores).length) || (b.redFlags && b.redFlags.length) || b.outcome ||
      b.fareNgn !== undefined || b.digitalTask || b.phoneTestId;
    if (hasScoring) {
      return { ok: false, error: "Scores, red flags, fare, the phone test and an outcome can only be recorded when the applicant was reached." };
    }
    return {
      ok: true,
      value: {
        ...base, attemptResult: b.attemptResult,
        scores: null, total: null, redFlags: [], suggestedOutcome: null, outcome: null,
        outcomeReason, fareNgn: null, digitalTask: null, phoneTestId: null,
      },
    };
  }

  // ── Reached ──
  const outcomeDef = RUBRIC.outcomes.find((o) => o.id === b.outcome);
  if (!outcomeDef) return { ok: false, error: "Please choose an outcome." };
  const outcome = outcomeDef.id;

  if (outcomeDef.reasonLabel && (!outcomeReason || outcomeReason.length < 5)) {
    return { ok: false, error: `${outcomeDef.label}: ${outcomeDef.reasonLabel}` };
  }

  let fareNgn: number | null = null;
  if (b.fareNgn !== undefined) {
    if (b.fareNgn < 0 || b.fareNgn > RUBRIC.maxFareNgn) {
      return { ok: false, error: `Fare must be between ₦0 and ₦${RUBRIC.maxFareNgn.toLocaleString("en-NG")}.` };
    }
    fareNgn = b.fareNgn;
  }

  let digitalTask: DigitalTaskResult | null = null;
  if (b.digitalTask) {
    if (!(DIGITAL_TASK_RESULTS as readonly string[]).includes(b.digitalTask)) return { ok: false, error: "Unknown phone test result." };
    digitalTask = b.digitalTask as DigitalTaskResult;
  }

  const redFlags = Array.from(new Set(b.redFlags ?? []));
  const unknownFlags = redFlags.filter((f) => !RUBRIC.redFlags.some((r) => r.id === f));
  if (unknownFlags.length) return { ok: false, error: `Unknown red flags: ${unknownFlags.join(", ")}.` };

  const scores = b.scores ?? {};
  const extra = Object.keys(scores).filter((k) => !RUBRIC.criteria.some((c) => c.id === k));
  if (extra.length) return { ok: false, error: `Unknown criteria: ${extra.join(", ")}.` };
  for (const c of RUBRIC.criteria) {
    const v = scores[c.id];
    if (v !== undefined && (v < 0 || v > c.maxPoints)) {
      return { ok: false, error: `"${c.label}" must be between 0 and ${c.maxPoints}.` };
    }
  }
  const allScored = RUBRIC.criteria.every((c) => scores[c.id] !== undefined);
  const anyScored = Object.keys(scores).length > 0;

  // Withdrawn: the applicant didn't consent, so nothing was scored.
  if (outcomeDef.noScores) {
    if (anyScored || redFlags.length) {
      return { ok: false, error: `"${outcomeDef.label}" is recorded without scores or red flags.` };
    }
    return {
      ok: true,
      value: {
        ...base, attemptResult: "reached",
        scores: null, total: null, redFlags: [], suggestedOutcome: null, outcome,
        outcomeReason, fareNgn, digitalTask, phoneTestId: b.phoneTestId ?? null,
      },
    };
  }

  // A red flag stops the scoring: what was scored so far is kept, the total
  // only when every area was scored.
  if (!redFlags.length && !allScored) {
    const missing = RUBRIC.criteria.find((c) => scores[c.id] === undefined)!;
    return { ok: false, error: `Please score "${missing.label}".` };
  }

  const minimum = RUBRIC.minimums.find((m) => m.blocks === outcome && scores[m.criterion] !== undefined && scores[m.criterion] < m.min);
  if (minimum) {
    const c = RUBRIC.criteria.find((x) => x.id === minimum.criterion)!;
    return { ok: false, error: `"${outcomeDef.label}" isn't possible with under ${minimum.min} of ${c.maxPoints} on "${c.label}".` };
  }

  const suggestion = suggestOutcome(allScored ? scores : null, redFlags);
  const forcedByFlag = redFlags.length > 0 && RUBRIC.redFlags.some((f) => redFlags.includes(f.id) && f.forces);
  if (suggestion && forcedByFlag && outcome !== suggestion.suggest) {
    return { ok: false, error: `A red flag was ticked, so the outcome must be "${labelOf(suggestion.suggest)}".` };
  }
  if (suggestion && !suggestion.accept.includes(outcome) && outcome !== "escalate" && (!outcomeReason || outcomeReason.length < 5)) {
    return {
      ok: false,
      error: `The suggested outcome is "${labelOf(suggestion.suggest)}". Please give a reason for choosing "${outcomeDef.label}".`,
    };
  }

  return {
    ok: true,
    value: {
      ...base, attemptResult: "reached",
      scores: anyScored ? scores : null,
      total: allScored ? computeTotal(scores) : null,
      redFlags, suggestedOutcome: suggestion?.suggest ?? null, outcome, outcomeReason,
      fareNgn, digitalTask, phoneTestId: b.phoneTestId ?? null,
    },
  };
}

function labelOf(id: string): string {
  return RUBRIC.outcomes.find((o) => o.id === id)?.label || id;
}

// What the form needs. Bands and minimums are left out while unconfirmed.
export function publicRubric() {
  return {
    version: RUBRIC.version,
    confirmed: RUBRIC.confirmed,
    criteria: RUBRIC.criteria,
    maxTotal: MAX_TOTAL,
    bands: RUBRIC.confirmed ? RUBRIC.bands : null,
    minimums: RUBRIC.confirmed ? RUBRIC.minimums : null,
    redFlags: RUBRIC.redFlags,
    outcomes: RUBRIC.outcomes,
    digitalTaskResults: RUBRIC.digitalTaskResults,
    maxFareNgn: RUBRIC.maxFareNgn,
    channels: RUBRIC.channels,
    attemptResults: ATTEMPT_RESULTS,
    unreachableAfterFailedAttempts: RUBRIC.unreachableAfterFailedAttempts,
  };
}
