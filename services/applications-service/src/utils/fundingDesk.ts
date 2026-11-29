import { randomUUID } from "crypto";

// Helpers for the Funding Desk routes. Ported from the website's
// lib/fundingDeskData.ts so the backend (now the source of truth) filters,
// sorts and flags duplicates exactly as the old Next.js API routes did.

export const FUNDING_EDITOR_ROLES = ["admin", "sub_admin", "funding_researcher", "verifier"];
export const FUNDING_VERIFIER_ROLES = ["admin", "sub_admin", "verifier"];
export const FUNDING_DELETE_ROLES = ["admin", "sub_admin"];

// Date.now() alone collides when two rows are written in the same millisecond
// (e.g. an update followed immediately by its audit log in a busy minute).
export function newFundingId(prefix: string): string {
  return `${prefix}-${Date.now()}-${randomUUID().slice(0, 8)}`;
}

export function slugify(title: string): string {
  return title
    .toLowerCase()
    .trim()
    .replace(/[^\w\s-]/g, "")
    .replace(/[\s_-]+/g, "-")
    .replace(/^-+|-+$/g, "");
}

type DeadlineFields = {
  isRollingDeadline?: boolean | null;
  hasUnknownDeadline?: boolean | null;
  closingDate?: string | null;
};

export function getDeadlineStatus(o: DeadlineFields): "open" | "closing_soon" | "closed" | "rolling" {
  if (o.isRollingDeadline || o.hasUnknownDeadline) return "rolling";
  if (!o.closingDate) return "open";
  const diffDays = Math.ceil((new Date(o.closingDate).getTime() - Date.now()) / 86_400_000);
  if (diffDays < 0) return "closed";
  if (diffDays <= 14) return "closing_soon";
  return "open";
}

export function normalizeUrl(url: string): string {
  try {
    const parsed = new URL(url.trim());
    return `${parsed.hostname}${parsed.pathname.replace(/\/+$/, "")}`.toLowerCase();
  } catch {
    return url.trim().toLowerCase().replace(/^https?:\/\//, "").replace(/\/+$/, "");
  }
}

// Levenshtein-based similarity in [0, 1].
export function calculateSimilarity(s1: string, s2: string): number {
  const longer = s1.length > s2.length ? s1.toLowerCase().trim() : s2.toLowerCase().trim();
  const shorter = s1.length > s2.length ? s2.toLowerCase().trim() : s1.toLowerCase().trim();
  if (longer.length === 0) return 1.0;

  const costs: number[] = [];
  for (let i = 0; i <= longer.length; i++) {
    let lastValue = i;
    for (let j = 0; j <= shorter.length; j++) {
      if (i === 0) {
        costs[j] = j;
      } else if (j > 0) {
        let newValue = costs[j - 1];
        if (longer.charAt(i - 1) !== shorter.charAt(j - 1)) {
          newValue = Math.min(Math.min(newValue, lastValue), costs[j]) + 1;
        }
        costs[j - 1] = lastValue;
        lastValue = newValue;
      }
    }
    if (i > 0) costs[shorter.length] = lastValue;
  }
  return (longer.length - costs[shorter.length]) / longer.length;
}

type DuplicateCandidate = {
  id: string;
  title: string;
  officialApplicationUrl: string;
  issuer: unknown;
};

export function checkDuplicateOpportunity(
  target: { officialApplicationUrl: string; title: string; issuerName: string },
  existing: DuplicateCandidate[],
): { isDuplicate: boolean; match?: DuplicateCandidate; score: number; reason?: string } {
  const targetUrl = normalizeUrl(target.officialApplicationUrl);

  for (const item of existing) {
    if (normalizeUrl(item.officialApplicationUrl) === targetUrl && targetUrl.length > 5) {
      return { isDuplicate: true, match: item, score: 1.0, reason: "Exact official application URL match found." };
    }

    const issuerName = (item.issuer as { name?: string } | null)?.name || "";
    const score =
      calculateSimilarity(target.title, item.title) * 0.7 +
      calculateSimilarity(target.issuerName, issuerName) * 0.3;

    if (score >= 0.8) {
      return {
        isDuplicate: true,
        match: item,
        score,
        reason: `High similarity (${Math.round(score * 100)}%) with existing record "${item.title}".`,
      };
    }
  }
  return { isDuplicate: false, score: 0 };
}

// Columns an editor may set through PATCH. Anything else in the body (id,
// createdBy, createdAt, updatedAt, unknown keys) is ignored so a client cannot
// rewrite authorship or crash the update with a non-column key.
export const EDITABLE_OPPORTUNITY_FIELDS = [
  "slug",
  "title",
  "summary",
  "fullDescription",
  "issuer",
  "category",
  "geography",
  "eligibleCountries",
  "targetBeneficiaries",
  "currency",
  "fundingMin",
  "fundingMax",
  "fundingAmountDisclosed",
  "fundingAmountNotes",
  "fundingType",
  "eligibilityCriteria",
  "applicationRequirements",
  "practicalNextSteps",
  "openingDate",
  "closingDate",
  "hasUnknownDeadline",
  "isRollingDeadline",
  "officialApplicationUrl",
  "sourceUrl",
  "status",
  "verificationNotes",
  "reVerificationDueDate",
] as const;

export function toNullableInt(value: unknown): number | null {
  if (value === undefined || value === null || value === "") return null;
  const n = Number(value);
  return Number.isFinite(n) ? Math.round(n) : null;
}
