// src/utils/verificationRubric.ts
//
// The scoring rules for verification calls come from
// src/config/verification-rubric.json (business values: Oriyon decides them,
// code doesn't). This module checks that file once at start-up, and checks
// each recorded call against it.
//
// While the rubric's "confirmed" is false (placeholder values), no suggested
// outcome is worked out or stored, so placeholder thresholds can't mislead.

import { z } from "zod";
import rubricFile from "../config/verification-rubric.json";

export const ATTEMPT_RESULTS = ["reached", "no_answer", "wrong_number", "rescheduled", "refused"] as const;
export type AttemptResult = (typeof ATTEMPT_RESULTS)[number];

const idSchema = z.string().regex(/^[a-z0-9_]{1,50}$/);

const rubricSchema = z
  .object({
    version: z.string().min(1).max(50),
    confirmed: z.boolean(),
    scale: z.object({ min: z.number().int(), max: z.number().int() }),
    criteria: z
      .array(
        z.object({
          id: idSchema,
          label: z.string().min(1),
          guidance: z.string().default(""),
          weight: z.number().int().min(1).default(1),
        })
      )
      .min(1),
    thresholds: z.object({ recommend: z.number(), waitlist: z.number() }),
    redFlags: z.array(
      z.object({
        id: idSchema,
        label: z.string().min(1),
        forces: z.enum(["escalate", "decline"]).nullable().default(null),
      })
    ),
    outcomes: z.array(z.object({ id: z.enum(["recommend", "waitlist", "decline", "escalate"]), label: z.string() })).min(1),
    channels: z.array(z.object({ id: idSchema, label: z.string().min(1) })).min(1),
    unreachableAfterFailedAttempts: z.number().int().min(1),
  })
  .refine((r) => r.scale.min < r.scale.max, "scale.min must be below scale.max")
  .refine((r) => r.thresholds.waitlist <= r.thresholds.recommend, "thresholds.waitlist must not exceed thresholds.recommend")
  .refine((r) => new Set(r.criteria.map((c) => c.id)).size === r.criteria.length, "criteria ids must be unique")
  .refine((r) => new Set(r.redFlags.map((f) => f.id)).size === r.redFlags.length, "redFlags ids must be unique");

export type Rubric = z.infer<typeof rubricSchema>;
export type Outcome = Rubric["outcomes"][number]["id"];

// Fails at start-up with a clear message if the config file is wrong.
export const RUBRIC: Rubric = (() => {
  const parsed = rubricSchema.safeParse(rubricFile);
  if (!parsed.success) {
    throw new Error(`[verification] config/verification-rubric.json is invalid: ${parsed.error.message}`);
  }
  return parsed.data;
})();

export const MAX_TOTAL = RUBRIC.criteria.reduce((sum, c) => sum + c.weight * RUBRIC.scale.max, 0);

export function computeTotal(scores: Record<string, number>): number {
  return RUBRIC.criteria.reduce((sum, c) => sum + c.weight * (scores[c.id] ?? 0), 0);
}

// Null while the rubric is unconfirmed. A red flag that forces an outcome wins
// over the score ("decline" over "escalate").
export function suggestOutcome(total: number, redFlags: string[]): Outcome | null {
  if (!RUBRIC.confirmed) return null;
  const forced = RUBRIC.redFlags.filter((f) => redFlags.includes(f.id) && f.forces).map((f) => f.forces);
  if (forced.includes("decline")) return "decline";
  if (forced.includes("escalate")) return "escalate";
  if (total >= RUBRIC.thresholds.recommend) return "recommend";
  if (total >= RUBRIC.thresholds.waitlist) return "waitlist";
  return "decline";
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
  correctsId: string | null;
}

// Checks one recorded call. Totals and suggestions are worked out here; values
// for them sent by the browser are never used.
export function validateAttempt(body: unknown): { ok: true; value: ValidAttempt } | { ok: false; error: string } {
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

  if (b.attemptResult !== "reached") {
    if ((b.scores && Object.keys(b.scores).length) || (b.redFlags && b.redFlags.length) || b.outcome) {
      return { ok: false, error: "Scores, red flags and an outcome can only be recorded when the applicant was reached." };
    }
    return {
      ok: true,
      value: {
        channel: b.channel, attemptResult: b.attemptResult, attemptedAt,
        scores: null, total: null, redFlags: [], suggestedOutcome: null, outcome: null,
        outcomeReason, notes, correctsId: b.correctsId ?? null,
      },
    };
  }

  // Reached: every criterion scored, within the scale, nothing extra.
  const scores = b.scores ?? {};
  const known = new Set(RUBRIC.criteria.map((c) => c.id));
  const extra = Object.keys(scores).filter((k) => !known.has(k));
  if (extra.length) return { ok: false, error: `Unknown criteria: ${extra.join(", ")}.` };
  for (const c of RUBRIC.criteria) {
    const v = scores[c.id];
    if (v === undefined) return { ok: false, error: `Please score "${c.label}".` };
    if (v < RUBRIC.scale.min || v > RUBRIC.scale.max) {
      return { ok: false, error: `"${c.label}" must be between ${RUBRIC.scale.min} and ${RUBRIC.scale.max}.` };
    }
  }

  const redFlags = Array.from(new Set(b.redFlags ?? []));
  const unknownFlags = redFlags.filter((f) => !RUBRIC.redFlags.some((r) => r.id === f));
  if (unknownFlags.length) return { ok: false, error: `Unknown red flags: ${unknownFlags.join(", ")}.` };

  if (!b.outcome || !RUBRIC.outcomes.some((o) => o.id === b.outcome)) {
    return { ok: false, error: "Please choose an outcome." };
  }
  const outcome = b.outcome as Outcome;

  const total = computeTotal(scores);
  const suggestedOutcome = suggestOutcome(total, redFlags);
  if (suggestedOutcome && outcome !== suggestedOutcome && (!outcomeReason || outcomeReason.length < 5)) {
    return { ok: false, error: `The suggested outcome is "${suggestedOutcome}". Please give a reason for choosing "${outcome}".` };
  }

  return {
    ok: true,
    value: {
      channel: b.channel, attemptResult: "reached", attemptedAt,
      scores, total, redFlags, suggestedOutcome, outcome, outcomeReason, notes,
      correctsId: b.correctsId ?? null,
    },
  };
}

// What the form needs. Thresholds are left out while unconfirmed.
export function publicRubric() {
  return {
    version: RUBRIC.version,
    confirmed: RUBRIC.confirmed,
    scale: RUBRIC.scale,
    criteria: RUBRIC.criteria,
    maxTotal: MAX_TOTAL,
    thresholds: RUBRIC.confirmed ? RUBRIC.thresholds : null,
    redFlags: RUBRIC.redFlags,
    outcomes: RUBRIC.outcomes,
    channels: RUBRIC.channels,
    attemptResults: ATTEMPT_RESULTS,
    unreachableAfterFailedAttempts: RUBRIC.unreachableAfterFailedAttempts,
  };
}
