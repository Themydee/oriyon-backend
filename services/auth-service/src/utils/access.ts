// ─────────────────────────────────────────────
// Access: scope and permissions for GET /auth/me
//
// The single place that turns an account's role and assignment into
//   • scope        — which area of the network the person covers
//   • permissions  — which portal sections the frontend may show them
//
// The frontend builds its menu from `permissions` and its coordinator views
// from `scope`. It holds no role lists of its own. Showing a section is not
// protection: the gateway and services still check every request.
//
// Scope rules match applications-service resolveScope() (cooperative.ts):
// LGA first, then state, then zone; admin and sub_admin cover everything;
// anyone else with no assignment gets "none".
// ─────────────────────────────────────────────

export type ScopeLevel = "all" | "state" | "zone" | "lga" | "none";

export interface Scope {
  level: ScopeLevel;
  state: string | null;
  zone: string | null;
  lga: string | null;
}

interface AccountAccessFields {
  role: string;
  assignedState: string | null;
  assignedLga: string | null;
  assignedZone: string | null;
}

const NETWORK_LEAD_ROLES = new Set(["coordinator", "state_coordinator", "zonal_coordinator", "lga_coordinator"]);

const clean = (value: string | null | undefined) => (value && value.trim()) || null;

function hasAssignment(account: AccountAccessFields): boolean {
  return Boolean(clean(account.assignedLga) || clean(account.assignedState) || clean(account.assignedZone));
}

// A network lead is a coordinator of any level, or a trainee / cooperative
// member who has been given an area (the gateway already lets such a trainee
// through requireRole("coordinator")).
export function isNetworkLead(account: AccountAccessFields): boolean {
  if (NETWORK_LEAD_ROLES.has(account.role)) return true;
  return (account.role === "trainee" || account.role === "cooperative") && hasAssignment(account);
}

export function resolveScope(account: AccountAccessFields): Scope {
  const lga = clean(account.assignedLga);
  const state = clean(account.assignedState);
  const zone = clean(account.assignedZone);

  if (account.role === "admin" || account.role === "sub_admin") {
    return { level: "all", state: null, zone: null, lga: null };
  }
  // Applicant verifiers cover exactly one state; none assigned means no access.
  if (account.role === "applicant_verifier") {
    return state
      ? { level: "state", state, zone: null, lga: null }
      : { level: "none", state: null, zone: null, lga: null };
  }
  if (isNetworkLead(account)) {
    if (lga) return { level: "lga", state, zone, lga };
    if (state) return { level: "state", state, zone, lga: null };
    if (zone) return { level: "zone", state: null, zone, lga: null };
  }
  return { level: "none", state: null, zone: null, lga: null };
}

// ─────────────────────────────────────────────
// Portal sections → roles that may see them.
// Moved from the frontend's app/admin/layout.tsx NAV list; behaviour is kept
// as it was. Network leads get their own short list below, as before.
// ─────────────────────────────────────────────
const SECTION_ROLES: Record<string, readonly string[]> = {
  applications:          ["admin", "sub_admin"],
  verification:          ["admin", "applicant_verifier"],
  staff_activity:        ["admin"],
  cohort_review:         ["admin"],
  funding_desk:          ["admin", "sub_admin", "funding_researcher", "verifier"],
  cooperative_admin:     ["admin"],
  workshops:             ["admin", "sub_admin"],
  events:                ["admin", "sub_admin"],
  corper_hub:            ["admin", "sub_admin", "corper", "trainer", "lead_trainer"],
  announcements:         ["admin", "sub_admin", "trainer", "lead_trainer", "corper"],
  users:                 ["admin", "sub_admin"],
  cohorts:               ["admin", "sub_admin", "trainer", "lead_trainer", "corper"],
  curriculum:            ["admin", "sub_admin", "trainer", "lead_trainer"],
  blog:                  ["admin", "sub_admin", "trainer", "lead_trainer"],
  readings:              ["admin", "trainer", "lead_trainer"],
  exams:                 ["admin", "trainer", "lead_trainer"],
  analytics:             ["admin", "trainer", "lead_trainer"],
  results:               ["admin", "sub_admin", "trainer", "lead_trainer", "corper"],
  practical_attendance:  ["admin", "sub_admin", "trainer", "lead_trainer", "corper"],
  trainer_reports:       ["admin", "sub_admin", "trainer", "lead_trainer"],
  trainer_tickets:       ["admin", "sub_admin"],
  week12:                ["admin", "sub_admin", "trainer", "lead_trainer", "corper"],
  appeals:               ["admin", "sub_admin", "trainer", "lead_trainer"],
  live_chat:             ["admin", "sub_admin", "trainer", "lead_trainer"],
  community:             ["admin", "sub_admin", "trainer", "lead_trainer", "corper"],
  platform_guides:       ["admin", "trainer", "lead_trainer", "corper"],
  profile:               ["admin", "sub_admin", "trainer", "lead_trainer", "corper"],
};

// What a network lead sees today: their cooperative view and the LMS.
const NETWORK_LEAD_SECTIONS = ["cooperative_lead", "lms"];

export function resolvePermissions(account: AccountAccessFields): string[] {
  if (isNetworkLead(account)) return [...NETWORK_LEAD_SECTIONS];

  if (account.role === "trainee" || account.role === "cooperative") return ["lms"];

  return Object.entries(SECTION_ROLES)
    .filter(([, roles]) => roles.includes(account.role))
    .map(([section]) => section);
}
