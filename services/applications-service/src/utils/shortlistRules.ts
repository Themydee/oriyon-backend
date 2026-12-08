// src/utils/shortlistRules.ts
//
// AUTOMATED SELECTION CRITERIA ENGINE (v2.2.2)
//
// Moved here from routes/applications.ts (evaluateAutoShortlist) so the rules
// can also be used by scripts without starting the service. The pass/fail
// decision is unchanged, rule for rule, including its known looseness (address
// substring match, missing age passes, "defense" spelling only). Rule changes
// are Oriyon's decision and must bump RULES_VERSION.
//
// What's new: the result also records the score and each rule that gave
// points, so admins and verifiers can see why someone was (not) shortlisted.
// The score is worked out even when a gate fails; `passed` still requires
// both gates.

export const RULES_VERSION = "v2.2.2";
export const SHORTLIST_THRESHOLD = 25;

type Text = string | null | undefined;

export interface ShortlistInput {
  age?: Text;
  address?: Text;
  whyJoin?: Text;
  dependantsDetail?: Text;
  isBreadwinner?: Text;
  hasDependants?: Text;
  fieldOfStudy?: Text;
  educationLevel?: Text;
  devices?: string[] | null;
  isDigitallyLiterate?: Text;
  internetUsage?: Text;
  ownsGoatFarm?: Text;
  hasGoatExperience?: Text;
  goatExperienceRating?: Text;
  committedFullTraining?: Text;
  declarationConfirmed?: boolean | null;
  isCoop?: Text;
  isCommunityMember?: Text;
}

export type ShortlistSource = "submission" | "scheduled_check" | "backfill";

export interface ShortlistResult {
  rulesVersion: string;
  source: ShortlistSource;
  passed: boolean;
  score: number;
  threshold: number;
  gates: {
    age: "pass" | "fail" | "not_given";
    residency: "pass" | "fail";
  };
  items: { id: string; label: string; points: number }[];
}

export function evaluateShortlist(app: ShortlistInput, source: ShortlistSource): ShortlistResult {
  // 1. AGE ELIGIBILITY GATE (Pass/Fail: 18 - 40). Missing or non-numeric age passes.
  let ageGate: ShortlistResult["gates"]["age"] = "not_given";
  if (app.age) {
    const ageNum = parseInt(app.age, 10);
    if (!isNaN(ageNum)) ageGate = ageNum < 18 || ageNum > 40 ? "fail" : "pass";
  }

  // 2. RESIDENCY GATE (Pass/Fail: Pilot States Only), substring match on address.
  const pilotStates = ["oyo", "edo", "kwara", "fct", "abuja"];
  const addressString = (app.address || "").toLowerCase();
  const residencyGate = pilotStates.some((state) => addressString.includes(state)) ? "pass" : "fail";

  const items: ShortlistResult["items"] = [];
  const add = (id: string, label: string, points: number) => items.push({ id, label, points });

  // 3. VULNERABILITY OR MARGINALIZATION SCORING (Max 20 Points)
  const detailsText = `${app.whyJoin || ""} ${app.dependantsDetail || ""}`.toLowerCase();
  if (detailsText.includes("widow") && (detailsText.includes("defense") || detailsText.includes("military") || detailsText.includes("soldier"))) {
    add("widow_of_military", "Widow of military/defence personnel (from free text)", 8);
  }

  if ((app.isBreadwinner === "yes" || app.isBreadwinner === "true") && (app.hasDependants === "yes" || app.hasDependants === "true")) {
    add("breadwinner_with_dependants", "Breadwinner with dependants", 5);
  }

  if (detailsText.includes("orphan") || detailsText.includes("orphaned")) {
    add("orphan", "Orphan (from free text)", 5);
  }

  // 4. EDUCATION LEVEL & DIGITAL INFRASTRUCTURE SCORING (Max 15 Points)
  const isAnimalScience = ["animal science", "animal husbandry"].some((field) =>
    (app.fieldOfStudy || "").toLowerCase().includes(field)
  );
  if (isAnimalScience) {
    add("animal_science", "Studied animal science/husbandry", 10);
  } else if (app.educationLevel && ["secondary", "diploma"].some((l) => app.educationLevel!.toLowerCase().includes(l))) {
    add("secondary_or_diploma", "Secondary or diploma education", 5);
  }

  const deviceList = app.devices || [];
  const hasSmartphone = deviceList.some((d) => d.toLowerCase().includes("smartphone") || d.toLowerCase().includes("phone"));
  if (hasSmartphone || app.isDigitallyLiterate === "yes" || app.internetUsage === "daily") {
    add("digital_access", "Smartphone, digitally literate or daily internet", 5);
  }

  // 5. EXISTING LIVESTOCK INVOLVEMENT (Max 15 Points)
  if (app.ownsGoatFarm === "yes" || app.ownsGoatFarm === "true" || app.hasGoatExperience === "yes") {
    add("goat_experience", "Owns a goat farm or has goat experience", 10);
    const rating = parseInt(app.goatExperienceRating || "0", 10);
    if (rating >= 3) add("goat_experience_rating", "Goat experience self-rating 3 or more", 5);
  }

  // 6. COMMITMENT TO TRAINING (Max 15 Points)
  if (app.committedFullTraining === "yes" || app.committedFullTraining === "true" || app.declarationConfirmed === true) {
    add("commitment", "Committed to full training or confirmed declaration", 15);
  }

  // 7. COMMUNITY LEADERSHIP POTENTIAL (Max 10 Points)
  if (app.isCoop === "yes" || app.isCommunityMember === "yes") {
    add("community", "Co-op or community member", 10);
  }

  const score = items.reduce((sum, i) => sum + i.points, 0);
  const passed = ageGate !== "fail" && residencyGate === "pass" && score >= SHORTLIST_THRESHOLD;

  return {
    rulesVersion: RULES_VERSION,
    source,
    passed,
    score,
    threshold: SHORTLIST_THRESHOLD,
    gates: { age: ageGate, residency: residencyGate },
    items,
  };
}

// Stored rows keep these three answers as JSON strings; turn them back into arrays.
export function parseJsonArray(value: unknown): string[] {
  if (Array.isArray(value)) return value.filter((v) => typeof v === "string");
  if (typeof value !== "string" || !value) return [];
  try {
    const parsed = JSON.parse(value);
    return Array.isArray(parsed) ? parsed.filter((v) => typeof v === "string") : [];
  } catch {
    return [];
  }
}
