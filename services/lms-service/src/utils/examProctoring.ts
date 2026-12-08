// src/utils/examProctoring.ts
//
// Exam proctoring rules (T11) from src/config/exam-proctoring.json: business
// values Oriyon decides, not code. The exam page gets them with the session
// (start / resume), and the violations route counts with them, so the page
// and the server always use the same numbers.
//
// A broken file never stops the service: it logs an error and uses the
// built-in defaults below (the same values as the draft file).

import { z } from "zod";
import proctoringFile from "../config/exam-proctoring.json";

const schema = z.object({
  version: z.string().min(1).max(50),
  confirmed: z.boolean(),
  fullscreenGraceSeconds: z.number().int().min(3).max(120),
  hiddenIgnoreSeconds: z.number().int().min(0).max(120),
  maxViolations: z.number().int().min(1).max(20),
});

export type ProctoringRules = z.infer<typeof schema>;

const DEFAULTS: ProctoringRules = {
  version: "built-in-defaults",
  confirmed: false,
  fullscreenGraceSeconds: 10,
  hiddenIgnoreSeconds: 10,
  maxViolations: 3,
};

export const PROCTORING: ProctoringRules = (() => {
  const parsed = schema.safeParse(proctoringFile);
  if (!parsed.success) {
    console.error("[lms-service] config/exam-proctoring.json is invalid; using built-in defaults:", parsed.error.flatten());
    return DEFAULTS;
  }
  if (!parsed.data.confirmed) {
    console.warn(`[lms-service] Exam proctoring rules ${parsed.data.version} are not confirmed by Oriyon yet.`);
  }
  return parsed.data;
})();

// What the exam page needs.
export function publicProctoring() {
  return {
    version: PROCTORING.version,
    fullscreenGraceSeconds: PROCTORING.fullscreenGraceSeconds,
    hiddenIgnoreSeconds: PROCTORING.hiddenIgnoreSeconds,
    maxViolations: PROCTORING.maxViolations,
  };
}

export type ViolationType = "tab_switch" | "fullscreen_exit" | "devtools" | "copy_paste";

// Whether a reported event counts towards maxViolations.
// - tab_switch with a duration: counts only if hidden for hiddenIgnoreSeconds or more.
//   Without a duration (pages loaded before this change) it counts, as before.
// - fullscreen_exit: the page only reports it after the grace period, so it counts.
export function countsAsViolation(type: ViolationType, durationMs: number | undefined): boolean {
  if (type === "tab_switch" && durationMs !== undefined) {
    return durationMs >= PROCTORING.hiddenIgnoreSeconds * 1000;
  }
  return true;
}
