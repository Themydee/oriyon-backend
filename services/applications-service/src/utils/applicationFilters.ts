// src/utils/applicationFilters.ts
//
// One set of filters for the admin applications list (GET /applications) and
// the CSV export (GET /applications/export), so the export always contains
// exactly what the list shows. All filtering happens in the database; the page
// no longer filters its 20 rows in the browser.
//
// Query parameters ("all" or empty = no filter):
//   status        pending | shortlisted | approved | rejection_review | rejected | archived
//   state         state key ("oyo") | none (no state yet)
//   ref           referral code | none
//   verification  see utils/verificationStatus.ts
//   site          unassigned | comma-separated values a training site is stored under
//   cohortId      cohort id
//   search        name, email, phone, business name, institution
//   gender        male | female | other
//   age           18-25 | 26-35 | 36-40 | 41-50 | 51-60
//   track         a track name (choice 1, choice 2 or approved role)
//   institution   lautech | ui | unilorin | other | any text
//   id            uploaded | missing  (ID uploaded with the application)
//   location      ogbomoso | outside_ogbomoso
//   sort          ogbomoso_first (Ogbomoso applicants first, then oldest first)
//
// The status filter is kept apart from the rest so the list can count every
// status tab under the same other filters.

import { and, eq, inArray, isNull, sql, SQL } from "drizzle-orm";
import { applications } from "../db/schema";
import { normalizeState } from "./state";
import { normalizeReferralCode } from "./referral";
import { parseVerificationFilter, verificationCondition } from "./verificationStatus";

export const APPLICATION_STATUSES = ["pending", "shortlisted", "approved", "rejection_review", "rejected", "archived"] as const;
export type ApplicationStatus = (typeof APPLICATION_STATUSES)[number];

const AGE_BANDS: Record<string, [number, number]> = {
  "18-25": [18, 25],
  "26-35": [26, 35],
  "36-40": [36, 40],
  "41-50": [41, 50],
  "51-60": [51, 60],
};

export const idUploadedSql = sql<boolean>`(${applications.idDocumentId} IS NOT NULL OR ${applications.idDocumentUrl} IS NOT NULL OR ${applications.idUploadedAt} IS NOT NULL)`;

// Same words the admin page has always used for "Ogbomoso / LAUTECH".
export const ogbomosoSql = sql<boolean>`(LOWER(CONCAT_WS(' ', ${applications.address}, ${applications.institution}, ${applications.lga})) ~ '(ogbomoso|ogbomosho|lautech)')`;

// First number in the free-text age ("25", "25 years").
const ageNumberSql = sql`NULLIF(SUBSTRING(${applications.age} FROM '^\\s*(\\d{1,3})'), '')::int`;

const institutionName = sql`LOWER(TRIM(COALESCE(${applications.institution}, '')))`;
const isLautech = sql`(${institutionName} ~ '(lautech|ladoke|akintola)')`;
const isUi = sql`(${institutionName} LIKE '%ibadan%' OR ${institutionName} = 'ui' OR ${institutionName} LIKE '% ui%')`;
const isUnilorin = sql`(${institutionName} LIKE '%ilorin%')`;

// LIKE pattern with the user's text taken literally.
function likeContains(text: string): string {
  return `%${text.replace(/[\\%_]/g, (c) => `\\${c}`)}%`;
}

function given(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const v = value.trim();
  return v && v.toLowerCase() !== "all" ? v : null;
}

export interface ApplicationFilters {
  // Every filter except status (for the status tab counts).
  base: SQL[];
  status: ApplicationStatus | null;
  ogbomosoFirst: boolean;
  // What was applied, for logs (search text is never logged).
  summary: Record<string, string>;
}

export function buildApplicationFilters(
  query: Record<string, unknown>
): { ok: true; filters: ApplicationFilters } | { ok: false; error: string } {
  const base: SQL[] = [eq(applications.isDeleted, false)];
  const summary: Record<string, string> = {};

  // status
  let status: ApplicationStatus | null = null;
  const rawStatus = given(query.status);
  if (rawStatus) {
    if (!(APPLICATION_STATUSES as readonly string[]).includes(rawStatus)) {
      return { ok: false, error: `status must be "all" or one of: ${APPLICATION_STATUSES.join(", ")}.` };
    }
    status = rawStatus as ApplicationStatus;
    summary.status = status;
  }

  // state
  const rawState = given(query.state);
  if (rawState) {
    if (rawState === "none") {
      base.push(isNull(applications.state));
      summary.state = "none";
    } else {
      const key = normalizeState(rawState);
      if (!key) return { ok: false, error: 'state must be "all", "none" or a Nigerian state, e.g. "oyo".' };
      base.push(eq(applications.state, key));
      summary.state = key;
    }
  }

  // ref
  const rawRef = given(query.ref);
  if (rawRef) {
    if (rawRef.toLowerCase() === "none") {
      base.push(isNull(applications.referralCode));
      summary.ref = "none";
    } else {
      const code = normalizeReferralCode(rawRef);
      if (!code) return { ok: false, error: 'ref must be a referral code (letters, numbers, - or _) or "none".' };
      base.push(eq(applications.referralCode, code));
      summary.ref = code;
    }
  }

  // verification
  const verification = parseVerificationFilter(query.verification);
  if (!verification.ok) return { ok: false, error: verification.error };
  if (verification.value) {
    base.push(verificationCondition(verification.value));
    summary.verification = verification.value;
  }

  // site
  const rawSite = given(query.site);
  if (rawSite) {
    if (rawSite === "unassigned") {
      base.push(sql`(${applications.trainingSiteId} IS NULL OR TRIM(${applications.trainingSiteId}) = '')`);
    } else {
      const siteValues = rawSite
        .split(",")
        .map((v) => v.trim().toLowerCase())
        .filter((v) => v && v.length <= 100)
        .slice(0, 10);
      if (siteValues.length) base.push(inArray(sql`LOWER(TRIM(${applications.trainingSiteId}))`, siteValues));
    }
    summary.site = rawSite.slice(0, 200);
  }

  // cohortId
  const rawCohort = given(query.cohortId);
  if (rawCohort) {
    base.push(eq(applications.cohortId, rawCohort));
    summary.cohortId = rawCohort.slice(0, 100);
  }

  // search (terms taken literally)
  const rawSearch = given(query.search);
  if (rawSearch) {
    const text = rawSearch.toLowerCase().slice(0, 100);
    const terms = text.split(/\s+/).filter(Boolean).slice(0, 5);
    const termConditions = terms.map((term) => {
      const q = likeContains(term);
      return sql`(
        LOWER(${applications.firstName}) LIKE ${q} OR
        LOWER(${applications.lastName}) LIKE ${q} OR
        LOWER(${applications.email}) LIKE ${q} OR
        LOWER(${applications.phone}) LIKE ${q} OR
        LOWER(COALESCE(${applications.businessName}, '')) LIKE ${q} OR
        LOWER(COALESCE(${applications.institution}, '')) LIKE ${q}
      )`;
    });
    const fullQ = likeContains(text);
    const fullName = sql`(
      LOWER(CONCAT(${applications.firstName}, ' ', ${applications.lastName})) LIKE ${fullQ} OR
      LOWER(CONCAT(${applications.lastName}, ' ', ${applications.firstName})) LIKE ${fullQ}
    )`;
    base.push(sql`(${and(...termConditions)} OR ${fullName})`);
    summary.search = "[given]";
  }

  // gender
  const rawGender = given(query.gender);
  if (rawGender) {
    const g = rawGender.toLowerCase();
    if (!["male", "female", "other"].includes(g)) return { ok: false, error: 'gender must be "all", "male", "female" or "other".' };
    base.push(sql`LOWER(TRIM(COALESCE(${applications.gender}, ''))) = ${g}`);
    summary.gender = g;
  }

  // age
  const rawAge = given(query.age);
  if (rawAge) {
    const band = AGE_BANDS[rawAge];
    if (!band) return { ok: false, error: `age must be "all" or one of: ${Object.keys(AGE_BANDS).join(", ")}.` };
    base.push(sql`${ageNumberSql} BETWEEN ${band[0]} AND ${band[1]}`);
    summary.age = rawAge;
  }

  // track
  const rawTrack = given(query.track);
  if (rawTrack) {
    const t = rawTrack.toLowerCase().slice(0, 200);
    base.push(sql`(
      LOWER(${applications.desiredRoleOption1}) = ${t} OR
      LOWER(${applications.desiredRoleOption2}) = ${t} OR
      LOWER(${applications.approvedRole}) = ${t}
    )`);
    summary.track = t;
  }

  // institution
  const rawInstitution = given(query.institution);
  if (rawInstitution) {
    const key = rawInstitution.toLowerCase().slice(0, 100);
    if (key === "lautech") base.push(isLautech);
    else if (key === "ui") base.push(isUi);
    else if (key === "unilorin") base.push(isUnilorin);
    else if (key === "other") base.push(sql`NOT (${isLautech} OR ${isUi} OR ${isUnilorin})`);
    else base.push(sql`${institutionName} LIKE ${likeContains(key)}`);
    summary.institution = key;
  }

  // id
  const rawId = given(query.id);
  if (rawId) {
    if (rawId === "uploaded") base.push(idUploadedSql);
    else if (rawId === "missing") base.push(sql`NOT ${idUploadedSql}`);
    else return { ok: false, error: 'id must be "all", "uploaded" or "missing".' };
    summary.id = rawId;
  }

  // location
  const rawLocation = given(query.location);
  if (rawLocation) {
    if (rawLocation === "ogbomoso") base.push(ogbomosoSql);
    else if (rawLocation === "outside_ogbomoso") base.push(sql`NOT ${ogbomosoSql}`);
    else return { ok: false, error: 'location must be "all", "ogbomoso" or "outside_ogbomoso".' };
    summary.location = rawLocation;
  }

  const ogbomosoFirst = given(query.sort) === "ogbomoso_first";
  if (ogbomosoFirst) summary.sort = "ogbomoso_first";

  return { ok: true, filters: { base, status, ogbomosoFirst, summary } };
}

// The status filter added to the base filters.
export function withStatus(filters: ApplicationFilters): SQL[] {
  return filters.status ? [...filters.base, eq(applications.status, filters.status)] : filters.base;
}
