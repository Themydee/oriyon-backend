// src/utils/state.ts
//
// One spelling for each Nigerian state, used for applications.state.
// Stored keys are lower-case and match the keys of the frontend's
// lib/lgaZones.ts LGA_ZONE_MAP (e.g. "oyo", "akwa ibom", "abuja (fct)").
// The export and verifier scoping compare these keys, so "Oyo State", "oyo"
// and "OYO" must all end up as "oyo".

export const STATE_KEYS = [
  "abia", "abuja (fct)", "adamawa", "akwa ibom", "anambra", "bauchi", "bayelsa",
  "benue", "borno", "cross river", "delta", "ebonyi", "edo", "ekiti", "enugu",
  "gombe", "imo", "jigawa", "kaduna", "kano", "katsina", "kebbi", "kogi", "kwara",
  "lagos", "nasarawa", "niger", "ogun", "ondo", "osun", "oyo", "plateau",
  "rivers", "sokoto", "taraba", "yobe", "zamfara",
] as const;

export type StateKey = (typeof STATE_KEYS)[number];

const STATE_SET: ReadonlySet<string> = new Set(STATE_KEYS);

const ALIASES: Record<string, StateKey> = {
  "nassarawa": "nasarawa",
  "akwa-ibom": "akwa ibom",
  "akwaibom": "akwa ibom",
  "cross-river": "cross river",
  "crossriver": "cross river",
};

// Returns the state key, or null when the value is empty, "Other" or not a
// Nigerian state. Null is deliberate: an unknown state must never be guessed,
// because verifier access will be decided by this value.
export function normalizeState(input: unknown): StateKey | null {
  if (typeof input !== "string") return null;
  let s = input.toLowerCase().replace(/\s+/g, " ").trim();
  s = s.replace(/,?\s*nigeria\.?$/, "").trim();
  if (!s) return null;

  if (/\babuja\b/.test(s) || /\bf\.?\s?c\.?\s?t\.?(?=\W|$)/.test(s)) return "abuja (fct)";

  s = s.replace(/\s+state$/, "").trim();
  const key = ALIASES[s] ?? s;
  return STATE_SET.has(key) ? (key as StateKey) : null;
}

// LGA is kept as the applicant gave it (it can be typed by hand for "Other"),
// only trimmed and length-capped. It is not used for access decisions.
export function cleanLga(input: unknown): string | null {
  if (typeof input !== "string") return null;
  const s = input.replace(/\s+/g, " ").trim().slice(0, 100);
  return s || null;
}
