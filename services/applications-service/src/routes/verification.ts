// src/routes/verification.ts
//
// GET  /verification/rubric                      call form rules (config/verification-rubric.json)
// GET  /verification/applications                list (20 per page, ?page=&search=&verification=)
// GET  /verification/applications/:id            one applicant
// GET  /verification/applications/:id/attempts   recorded calls, newest first
// POST /verification/applications/:id/attempts   record a call (insert-only)
// POST /verification/applications/:id/phone-test  start the live phone test (new code)
// GET  /verification/applications/:id/phone-test  latest phone test and its answers
// POST /verification/applications/:id/booking     book, or rebook (reason required)
// POST /verification/applications/:id/booking/cancel
// POST /verification/applications/:id/booking/release  admin: free the applicant
// PUT  /verification/applications/:id/training-site    set the applicant's preferred training site
// GET  /verification/bookings/summary             admin: bookings per verifier
//
// Bookings (utils/verificationBooking.ts): once a verifier books an applicant,
// the applicant is theirs. Other verifiers get 403 code "booked_by_colleague"
// on the applicant, its calls and phone test, can't book them, and see the
// applicant on the list without a phone number. This lasts while the booking
// is live and after the booked call is recorded; it ends on cancel or lapse
// before a call, or when an admin releases the applicant.
//
// For the Applicant Verification Team (role applicant_verifier) and admins.
// The gateway allows only those two roles; the role and scope are checked here
// again on every request.
//
//   applicant_verifier  sees applicants in their own state whose status is in
//                       config/verification-scope.json (pending, shortlisted,
//                       approved), except anyone from Cohort 1 (application in
//                       that cohort, or email of a Cohort 1 member account;
//                       utils/verificationScope.ts). The list may narrow to one
//                       of those statuses with ?status= (default shortlisted).
//                       The state comes from their account (token), never from
//                       the request. No state, or an unknown one: 403.
//   admin               may pick ?state= and ?status= (list default: shortlisted;
//                       one applicant and its calls: any status).
//
// Calls are never edited or deleted. A correction is a new row with
// correctsId; a verifier may correct only their own calls.
//
// Only the columns listed below leave the database. Never returned: full
// address, email, referees, household and disability details, review notes,
// rejection and KYC reasons, ID documents or links, shortlist reasons.
//
// Every read is written to verification_access_log before data is sent;
// if that fails, nothing is sent. Recorded calls carry the verifier's id.

import { Router, Request, Response } from "express";
import { and, asc, count, eq, inArray, isNull, notInArray, or, sql, SQL } from "drizzle-orm";
import { db } from "../index";
import { applications } from "../db/schema";
import { normalizeState } from "../utils/state";
import { EXCLUDED_COHORT_IDS, SCOPE, excludedMemberEmails } from "../utils/verificationScope";
import { parseJsonArray } from "../utils/shortlistRules";
import { RUBRIC, publicRubric, validateAttempt } from "../utils/verificationRubric";
import { PHONE_TEST, PhoneTestAnswers, compareAnswers, newCode, randomWord } from "../utils/phoneTest";
import {
  BOOKING,
  bookingColumns,
  bookingCondition,
  holdsLock,
  liveBooking,
  lockMessage,
  parseBookingFilter,
  presentBooking,
  validateBookingBody,
} from "../utils/verificationBooking";
import { SITES, siteEditable, validateSiteChange } from "../utils/verificationSites";
import { sendMissedCallSms } from "../messaging/applicantMessages";
import { internalHeaders } from "../middleware/internalAuth";
import {
  callCountSql,
  isoUtc,
  lastCallAtSql,
  lastCallResultSql,
  parseVerificationFilter,
  verificationCondition,
  verificationOutcomeSql,
  verificationStateSql,
} from "../utils/verificationStatus";

const router = Router();

const VERIFIER_ROLE = "applicant_verifier";
const PAGE_SIZE = 20;
const STATUSES = ["pending", "shortlisted", "approved", "rejection_review", "rejected", "archived"] as const;
type Status = (typeof STATUSES)[number];

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const idUploaded = sql<boolean>`(${applications.idDocumentId} IS NOT NULL OR ${applications.idDocumentUrl} IS NOT NULL OR ${applications.idUploadedAt} IS NOT NULL)`;

const listSelection = {
  id: applications.id,
  firstName: applications.firstName,
  lastName: applications.lastName,
  phone: applications.phone,
  gender: applications.gender,
  age: applications.age,
  state: applications.state,
  lga: applications.lga,
  trainingSiteId: applications.trainingSiteId,
  desiredRoleOption1: applications.desiredRoleOption1,
  desiredRoleOption2: applications.desiredRoleOption2,
  educationLevel: applications.educationLevel,
  idUploaded,
  status: applications.status,
  submittedAt: applications.submittedAt,
  // Verification progress (utils/verificationStatus.ts)
  verificationState: verificationStateSql,
  verificationOutcome: verificationOutcomeSql,
  lastCallAt: lastCallAtSql,
  lastCallResult: lastCallResultSql,
  callCount: callCountSql,
  // Live call booking (utils/verificationBooking.ts)
  ...bookingColumns,
};

const detailSelection = {
  ...listSelection,
  // Education
  fieldOfStudy: applications.fieldOfStudy,
  institution: applications.institution,
  graduationYear: applications.graduationYear,
  // Livestock experience
  hasGoatExperience: applications.hasGoatExperience,
  goatExperienceRating: applications.goatExperienceRating,
  ownsGoatFarm: applications.ownsGoatFarm,
  yearsOperated: applications.yearsOperated,
  highestAnimals: applications.highestAnimals,
  // Digital readiness
  isDigitallyLiterate: applications.isDigitallyLiterate,
  digitalLiteracyRating: applications.digitalLiteracyRating,
  internetUsage: applications.internetUsage,
  devices: applications.devices,
  onlineTraining: applications.onlineTraining,
  // Motivation & commitment
  benefitedBefore: applications.benefitedBefore,
  biggestChallenge: applications.biggestChallenge,
  whyJoin: applications.whyJoin,
  hopesToAchieve: applications.hopesToAchieve,
  willingTraceability: applications.willingTraceability,
  hasAccess: applications.hasAccess,
  willingChampion: applications.willingChampion,
  committedFullTraining: applications.committedFullTraining,
};

type Access =
  | {
      ok: true;
      role: string;
      userId: string | null;
      state: string | null;
      // What the list shows: one status or "all" (for verifiers, all their statuses).
      status: Status | "all";
      // The statuses this request may touch; null = any.
      statuses: Status[] | null;
      // Verifiers only: Cohort 1 member emails to leave out; null = no cohort filter.
      excludedEmails: string[] | null;
    }
  | { ok: false; httpStatus: number; error: string };

// Works out what this caller may see. Fails closed. Only the list route
// passes { list: true }, which lets a verifier narrow to one status.
async function resolveAccess(req: Request, adminDefaultStatus: Status | "all", opts: { list?: boolean } = {}): Promise<Access> {
  const role = String(req.headers["x-user-role"] || "").toLowerCase();
  const userId = (req.headers["x-user-id"] as string | undefined) || null;

  if (role === VERIFIER_ROLE) {
    const state = normalizeState(req.headers["x-user-assigned-state"]);
    if (!state) {
      return { ok: false, httpStatus: 403, error: "No state is assigned to your account. Please ask an admin to assign one." };
    }
    const allowed = SCOPE.verifierStatuses as Status[];
    let status: Status | "all" = "all";
    let statuses: Status[] = allowed;
    if (opts.list) {
      const raw = String(req.query.status || SCOPE.defaultVerifierStatus).trim();
      if (raw !== "all" && !allowed.includes(raw as Status)) {
        return { ok: false, httpStatus: 400, error: `status must be "all" or one of: ${allowed.join(", ")}.` };
      }
      status = raw as Status | "all";
      statuses = raw === "all" ? allowed : [raw as Status];
    }
    const excludedEmails = await excludedMemberEmails(req);
    if (!excludedEmails) {
      return { ok: false, httpStatus: 503, error: "The applicant list can't be loaded right now. Please try again in a few minutes." };
    }
    return { ok: true, role, userId, state, status, statuses, excludedEmails };
  }

  if (role === "admin") {
    const rawState = String(req.query.state || "all").trim();
    let state: string | null = null;
    if (rawState !== "all") {
      state = normalizeState(rawState);
      if (!state) return { ok: false, httpStatus: 400, error: 'state must be "all" or a Nigerian state, e.g. "oyo".' };
    }
    const rawStatus = String(req.query.status || adminDefaultStatus).trim();
    if (rawStatus !== "all" && !STATUSES.includes(rawStatus as Status)) {
      return { ok: false, httpStatus: 400, error: `status must be "all" or one of: ${STATUSES.join(", ")}.` };
    }
    return {
      ok: true, role, userId, state,
      status: rawStatus as Status | "all",
      statuses: rawStatus === "all" ? null : [rawStatus as Status],
      excludedEmails: null,
    };
  }

  return { ok: false, httpStatus: 403, error: "Access denied." };
}

function scopeConditions(access: Extract<Access, { ok: true }>): SQL[] {
  const conditions: SQL[] = [eq(applications.isDeleted, false)];
  if (access.statuses) conditions.push(inArray(applications.status, access.statuses));
  if (access.state) conditions.push(eq(applications.state, access.state));
  // Verifiers: nobody from an excluded cohort (Cohort 1).
  if (access.excludedEmails) {
    if (EXCLUDED_COHORT_IDS.length) {
      conditions.push(or(isNull(applications.cohortId), notInArray(applications.cohortId, EXCLUDED_COHORT_IDS))!);
    }
    if (access.excludedEmails.length) {
      conditions.push(notInArray(sql`LOWER(TRIM(${applications.email}))`, access.excludedEmails));
    }
  }
  return conditions;
}

async function logAccess(entry: {
  userId: string | null;
  role: string;
  action: "list" | "view" | "history" | "phone_test" | "booking" | "site_change";
  applicationId?: string | null;
  filters?: Record<string, unknown> | null;
}) {
  await db.execute(sql`
    INSERT INTO verification_access_log (user_id, user_role, action, application_id, filters)
    VALUES (${entry.userId}, ${entry.role}, ${entry.action}, ${entry.applicationId ?? null},
            ${entry.filters ? JSON.stringify(entry.filters) : null}::text::jsonb)
  `);
}

// LIKE pattern with the user's text taken literally.
function likePattern(text: string): string {
  return `%${text.replace(/[\\%_]/g, (c) => `\\${c}`)}%`;
}

router.get("/rubric", async (req: Request, res: Response) => {
  const access = await resolveAccess(req, "all");
  if (!access.ok) return res.status(access.httpStatus).json({ error: access.error });
  return res.json(publicRubric());
});

router.get("/applications", async (req: Request, res: Response) => {
  const access = await resolveAccess(req, "shortlisted", { list: true });
  if (!access.ok) return res.status(access.httpStatus).json({ error: access.error });

  const page = Math.max(1, parseInt(String(req.query.page || 1), 10) || 1);
  const search = String(req.query.search || "").trim().slice(0, 100);
  const verification = parseVerificationFilter(req.query.verification);
  if (!verification.ok) return res.status(400).json({ error: verification.error });
  const booking = parseBookingFilter(req.query.booking);
  if (!booking.ok) return res.status(400).json({ error: booking.error });

  const conditions = scopeConditions(access);
  if (verification.value) conditions.push(verificationCondition(verification.value));
  if (booking.value) conditions.push(bookingCondition(booking.value, access.userId));
  if (search) {
    const terms = search.toLowerCase().split(/\s+/).filter(Boolean).slice(0, 5);
    for (const term of terms) {
      const q = likePattern(term);
      const digits = term.replace(/\D/g, "");
      conditions.push(sql`(
        LOWER(${applications.firstName}) LIKE ${q} OR
        LOWER(${applications.lastName}) LIKE ${q}
        ${digits.length >= 4 ? sql`OR regexp_replace(${applications.phone}, '\\D', '', 'g') LIKE ${likePattern(digits)}` : sql``}
      )`);
    }
  }
  const where = and(...conditions);

  try {
    await logAccess({
      userId: access.userId,
      role: access.role,
      action: "list",
      filters: {
        state: access.state ?? "all",
        status: access.status,
        page,
        search: search ? "[given]" : null,
        verification: verification.value ?? "all",
        booking: booking.value ?? "all",
      },
    });
  } catch (err: any) {
    console.error("[verification] Access log error:", err?.message || err);
    return res.status(500).json({ error: "The list could not be loaded. Please try again." });
  }

  try {
    const [{ total }] = await db.select({ total: count() }).from(applications).where(where);
    const rows = await db
      .select(listSelection)
      .from(applications)
      .where(where)
      .orderBy(asc(applications.submittedAt), asc(applications.id))
      .limit(PAGE_SIZE)
      .offset((page - 1) * PAGE_SIZE);

    return res.json({
      applications: rows.map((r) => presentBooking(r, access)),
      total: Number(total || 0),
      page,
      limit: PAGE_SIZE,
      totalPages: Math.max(1, Math.ceil(Number(total || 0) / PAGE_SIZE)),
      scope: { state: access.state, status: access.status },
      // The status choices this person has on the list.
      statusChoices: access.role === "admin" ? ["all", ...STATUSES] : ["all", ...SCOPE.verifierStatuses],
      // Only admins may pick another state or status; the page shows the picker from this.
      canChooseScope: access.role === "admin",
    });
  } catch (err: any) {
    console.error("[verification] List error:", err?.message || err);
    return res.status(500).json({ error: "The list could not be loaded. Please try again." });
  }
});

router.get("/applications/:id", async (req: Request, res: Response) => {
  const access = await resolveAccess(req, "all");
  if (!access.ok) return res.status(access.httpStatus).json({ error: access.error });

  const notFound = () => res.status(404).json({ error: "Applicant not found." });
  const id = req.params.id;
  if (!UUID.test(id)) return notFound();

  try {
    const [row] = await db
      .select(detailSelection)
      .from(applications)
      .where(and(eq(applications.id, id), ...scopeConditions(access)))
      .limit(1);

    // Out of scope looks exactly like not found.
    if (!row) return notFound();

    // A colleague has this applicant: nothing about them is sent.
    const presented = presentBooking(row, access);
    if (presented.lockedOut) {
      return res.status(403).json({
        error: lockMessage(presented.lock?.heldByName ?? null),
        code: "booked_by_colleague",
        bookedBy: presented.lock?.heldByName ?? null,
      });
    }

    try {
      await logAccess({ userId: access.userId, role: access.role, action: "view", applicationId: id });
    } catch (logErr: any) {
      console.error("[verification] Access log error:", logErr?.message || logErr);
      return res.status(500).json({ error: "The applicant could not be opened. Please try again." });
    }

    // Booking history (newest first): admins in full; the verifier who has the
    // applicant sees it without anyone's email.
    let bookingHistory: any[] | undefined;
    if (access.role === "admin" || presented.lock?.heldByMe) {
      const rows = await bookingHistoryOf(id);
      bookingHistory = access.role === "admin" ? rows : rows.map((h) => verifierHistoryEntry(h, access.userId));
    }

    const siteChanges = (await siteChangesOf(id)).map((c) => presentSiteChange(c, access));

    return res.json({
      ...presented,
      bookingHistory,
      // Preferred training site (PUT …/training-site).
      siteChoices: SITES.siteIds,
      siteEditable: siteEditable(row.status),
      siteChanges,
      devices: parseJsonArray(row.devices),
      biggestChallenge: parseJsonArray(row.biggestChallenge),
      hasAccess: parseJsonArray(row.hasAccess),
    });
  } catch (err: any) {
    console.error("[verification] Detail error:", err?.message || err);
    return res.status(500).json({ error: "The applicant could not be opened. Please try again." });
  }
});

// ── Recorded calls ──

const attemptSelection = sql`
  id, application_id AS "applicationId", verifier_id AS "verifierId", verifier_email AS "verifierEmail",
  verifier_role AS "verifierRole", ${isoUtc(sql`attempted_at`)} AS "attemptedAt", channel, attempt_result AS "attemptResult",
  scores, total, red_flags AS "redFlags", suggested_outcome AS "suggestedOutcome", outcome,
  outcome_reason AS "outcomeReason", notes, rubric_version AS "rubricVersion", corrects_id AS "correctsId",
  fare_ngn AS "fareNgn", digital_task AS "digitalTask", phone_test_id AS "phoneTestId",
  source, ${isoUtc(sql`created_at`)} AS "createdAt",
  EXISTS (SELECT 1 FROM application_verifications c WHERE c.corrects_id = application_verifications.id) AS "corrected"`;

function rowsOf(result: any): any[] {
  return (result?.rows ?? result ?? []) as any[];
}

// JSON written before patch 30 was stored as a JSON *string* (postgres-js
// encoded the already-stringified value again because of the ::jsonb cast),
// so it reads back as text. Parse that; leave real objects/arrays alone.
// New writes use ::text::jsonb and store proper JSON.
function fromJson<T>(value: unknown): T | null {
  if (value == null) return null;
  if (typeof value !== "string") return value as T;
  try {
    return JSON.parse(value) as T;
  } catch {
    return null;
  }
}

// Admins see who recorded each call; verifiers see "you" or a colleague.
// canCorrect mirrors the POST rules so the page only offers what will work.
function presentAttempt(row: any, access: Extract<Access, { ok: true }>) {
  const { verifierId, verifierEmail, ...rest } = row;
  const mine = !!access.userId && verifierId === access.userId;
  return {
    ...rest,
    scores: fromJson<Record<string, number>>(row.scores),
    redFlags: fromJson<string[]>(row.redFlags),
    recordedByMe: mine,
    recordedBy: access.role === "admin" ? verifierEmail || verifierId || "Unknown" : mine ? "You" : "Another team member",
    canCorrect: !row.corrected && (access.role === "admin" || mine),
  };
}

// The applicant exists, isn't deleted and is in this caller's scope.
async function inScope(access: Extract<Access, { ok: true }>, id: string): Promise<boolean> {
  const [row] = await db
    .select({ id: applications.id })
    .from(applications)
    .where(and(eq(applications.id, id), ...scopeConditions(access)))
    .limit(1);
  return !!row;
}

const USER_SERVICE_URL = (process.env.USER_SERVICE_URL || "http://localhost:3002").replace(/\/$/, "");

// The caller's first name from user-service, for "Booked by Aisha". Never
// blocks a booking: null if the lookup fails.
async function callerFirstName(req: Request): Promise<string | null> {
  const identity: Record<string, string> = {};
  for (const name of ["x-user-id", "x-user-email", "x-user-role"]) {
    const v = req.headers[name];
    if (typeof v === "string" && v) identity[name] = v;
  }
  try {
    const res = await fetch(`${USER_SERVICE_URL}/users/me/first-name`, {
      headers: { ...identity, ...internalHeaders() },
      signal: AbortSignal.timeout(5_000),
    });
    if (!res.ok) {
      console.error(`[verification] first-name lookup returned ${res.status}`);
      return null;
    }
    const data = (await res.json()) as any;
    const name = typeof data?.firstName === "string" ? data.firstName.trim().slice(0, 100) : "";
    return name || null;
  } catch (err: any) {
    console.error("[verification] first-name lookup failed:", err?.message || err);
    return null;
  }
}

// The applicant's live booking, if any.
async function liveBookingOf(id: string): Promise<{ id: string; verifierId: string; verifierFirstName: string | null; slotAt: string } | null> {
  const [row] = rowsOf(await db.execute(sql`
    SELECT b.id, b.verifier_id AS "verifierId", b.verifier_first_name AS "verifierFirstName", ${isoUtc(sql`b.slot_at`)} AS "slotAt"
    FROM verification_bookings b
    WHERE b.application_id = ${id} AND ${liveBooking}
    ORDER BY b.created_at DESC LIMIT 1
  `));
  return row ?? null;
}

// The verifier who has the applicant (utils/verificationBooking.ts), if any.
async function lockHolderOf(
  id: string,
  client: Pick<typeof db, "execute"> = db, // or a transaction
): Promise<{ verifierId: string; verifierEmail: string | null; verifierFirstName: string | null } | null> {
  const [row] = rowsOf(await client.execute(sql`
    SELECT b.verifier_id AS "verifierId", b.verifier_email AS "verifierEmail", b.verifier_first_name AS "verifierFirstName"
    FROM verification_bookings b
    WHERE b.application_id = ${id} AND ${holdsLock}
    ORDER BY b.created_at DESC LIMIT 1
  `));
  return row ?? null;
}

// Error message when a colleague has the applicant; null if the caller may go
// ahead (nobody has them, they're the caller's, or the caller is an admin).
async function bookedByOther(access: Extract<Access, { ok: true }>, id: string): Promise<string | null> {
  if (access.role === "admin") return null;
  const holder = await lockHolderOf(id);
  if (!holder || holder.verifierId === access.userId) return null;
  return lockMessage(holder.verifierFirstName);
}

const lockedResponse = (res: Response, message: string) =>
  res.status(403).json({ error: message, code: "booked_by_colleague" });

// Every booking for one applicant, newest first, with the time it replaced
// and why it was rebooked (from the row it replaced).
async function bookingHistoryOf(id: string): Promise<any[]> {
  return rowsOf(await db.execute(sql`
    SELECT b.id, b.verifier_id AS "verifierId", b.verifier_email AS "verifierEmail", b.verifier_first_name AS "verifierFirstName",
      ${isoUtc(sql`b.slot_at`)} AS "slotAt", b.note,
      ${isoUtc(sql`b.created_at`)} AS "createdAt", b.created_by_id AS "createdById", b.created_by_email AS "createdByEmail",
      ${isoUtc(sql`b.ended_at`)} AS "endedAt", b.end_reason AS "endReason", b.ended_by_email AS "endedByEmail",
      b.cancel_reason AS "cancelReason",
      ${isoUtc(sql`b.released_at`)} AS "releasedAt", b.released_by_email AS "releasedByEmail", b.release_reason AS "releaseReason",
      b.replaces_id AS "replacesId",
      ${isoUtc(sql`p.slot_at`)} AS "previousSlotAt", p.rebook_category AS "rebookCategory", p.rebook_note AS "rebookNote"
    FROM verification_bookings b
    LEFT JOIN verification_bookings p ON p.id = b.replaces_id
    WHERE b.application_id = ${id}
    ORDER BY b.created_at DESC
    LIMIT 50
  `));
}

// The same history for the verifier who has the applicant: no emails or ids.
function verifierHistoryEntry(h: any, userId: string | null) {
  return {
    id: h.id,
    verifierFirstName: h.verifierFirstName,
    slotAt: h.slotAt,
    note: h.note,
    createdAt: h.createdAt,
    createdByMe: !!userId && h.createdById === userId,
    endedAt: h.endedAt,
    endReason: h.endReason,
    cancelReason: h.cancelReason,
    releasedAt: h.releasedAt,
    replacesId: h.replacesId,
    previousSlotAt: h.previousSlotAt,
    rebookCategory: h.rebookCategory,
    rebookNote: h.rebookNote,
  };
}

// ── Preferred training site ──

// Site changes for one applicant, newest first.
async function siteChangesOf(id: string): Promise<any[]> {
  return rowsOf(await db.execute(sql`
    SELECT id, old_site_id AS "oldSiteId", new_site_id AS "newSiteId", changed_by_id AS "changedById",
      changed_by_email AS "changedByEmail", changed_by_role AS "changedByRole", note,
      ${isoUtc(sql`created_at`)} AS "createdAt"
    FROM application_site_changes
    WHERE application_id = ${id}
    ORDER BY created_at DESC
    LIMIT 20
  `));
}

// Admins see who changed the site; verifiers see "You" or a colleague.
function presentSiteChange(row: any, access: Extract<Access, { ok: true }>) {
  const { changedById, changedByEmail, changedByRole, ...rest } = row;
  const mine = !!access.userId && changedById === access.userId;
  return {
    ...rest,
    changedByMe: mine,
    changedBy: access.role === "admin" ? changedByEmail || changedById || "Unknown" : mine ? "You" : "Another team member",
  };
}

router.get("/applications/:id/attempts", async (req: Request, res: Response) => {
  const access = await resolveAccess(req, "all");
  if (!access.ok) return res.status(access.httpStatus).json({ error: access.error });

  const notFound = () => res.status(404).json({ error: "Applicant not found." });
  const id = req.params.id;
  if (!UUID.test(id)) return notFound();

  try {
    if (!(await inScope(access, id))) return notFound();

    const locked = await bookedByOther(access, id);
    if (locked) return lockedResponse(res, locked);

    try {
      await logAccess({ userId: access.userId, role: access.role, action: "history", applicationId: id });
    } catch (logErr: any) {
      console.error("[verification] Access log error:", logErr?.message || logErr);
      return res.status(500).json({ error: "The call history could not be loaded. Please try again." });
    }

    const rows = rowsOf(await db.execute(sql`
      SELECT ${attemptSelection}
      FROM application_verifications
      WHERE application_id = ${id}
      ORDER BY attempted_at DESC, created_at DESC
      LIMIT 200
    `));
    return res.json({ attempts: rows.map((r) => presentAttempt(r, access)) });
  } catch (err: any) {
    console.error("[verification] History error:", err?.message || err);
    return res.status(500).json({ error: "The call history could not be loaded. Please try again." });
  }
});

router.post("/applications/:id/attempts", async (req: Request, res: Response) => {
  const access = await resolveAccess(req, "all");
  if (!access.ok) return res.status(access.httpStatus).json({ error: access.error });
  if (!access.userId) return res.status(403).json({ error: "Access denied." });

  const notFound = () => res.status(404).json({ error: "Applicant not found." });
  const id = req.params.id;
  if (!UUID.test(id)) return notFound();

  const checked = validateAttempt(req.body);
  if (!checked.ok) return res.status(400).json({ error: checked.error });
  const a = checked.value;

  try {
    if (!(await inScope(access, id))) return notFound();

    // Corrections to past records are allowed; new calls follow the booking.
    const blocked = a.correctsId ? null : await bookedByOther(access, id);
    if (blocked) return lockedResponse(res, blocked);

    if (a.correctsId) {
      const [target] = rowsOf(await db.execute(sql`
        SELECT id, verifier_id AS "verifierId",
          EXISTS (SELECT 1 FROM application_verifications c WHERE c.corrects_id = application_verifications.id) AS "corrected"
        FROM application_verifications
        WHERE id = ${a.correctsId} AND application_id = ${id}
      `));
      if (!target) return res.status(400).json({ error: "The call being corrected was not found for this applicant." });
      if (target.corrected) return res.status(409).json({ error: "That call has already been corrected. Correct the newer record instead." });
      if (access.role !== "admin" && target.verifierId !== access.userId) {
        return res.status(403).json({ error: "You can only correct calls you recorded." });
      }
    }

    if (a.phoneTestId) {
      const [test] = rowsOf(await db.execute(sql`
        SELECT id FROM verification_phone_tests WHERE id = ${a.phoneTestId} AND application_id = ${id}
      `));
      if (!test) return res.status(400).json({ error: "That phone test doesn't belong to this applicant." });
    }

    // A double-clicked Save shouldn't record the same call twice.
    const [recent] = rowsOf(await db.execute(sql`
      SELECT id FROM application_verifications
      WHERE application_id = ${id} AND verifier_id = ${access.userId}
        AND attempt_result = ${a.attemptResult}
        AND corrects_id IS NOT DISTINCT FROM ${a.correctsId}::uuid
        AND created_at > now() - interval '15 seconds'
      LIMIT 1
    `));
    if (recent) return res.status(409).json({ error: "This call was just recorded. Refresh to see it." });

    const userEmail = (req.headers["x-user-email"] as string | undefined) || null;
    const [inserted] = rowsOf(await db.execute(sql`
      INSERT INTO application_verifications (
        application_id, verifier_id, verifier_email, verifier_role, attempted_at, channel, attempt_result,
        scores, total, red_flags, suggested_outcome, outcome, outcome_reason, notes, rubric_version,
        fare_ngn, digital_task, phone_test_id, corrects_id, source
      ) VALUES (
        ${id}, ${access.userId}, ${userEmail}, ${access.role}, ${a.attemptedAt.toISOString()}::timestamptz AT TIME ZONE 'UTC',
        ${a.channel}, ${a.attemptResult},
        ${a.scores ? JSON.stringify(a.scores) : null}::text::jsonb, ${a.total},
        ${a.redFlags.length ? JSON.stringify(a.redFlags) : null}::text::jsonb,
        ${a.suggestedOutcome}, ${a.outcome}, ${a.outcomeReason}, ${a.notes}, ${RUBRIC.version},
        ${a.fareNgn}, ${a.digitalTask}, ${a.phoneTestId}::uuid, ${a.correctsId}::uuid, 'portal'
      )
      RETURNING ${attemptSelection}
    `));

    // The booked call happened: the booking has done its job.
    if ((a.attemptResult === "reached" || a.attemptResult === "refused") && !a.correctsId) {
      try {
        await db.execute(sql`
          UPDATE verification_bookings
          SET ended_at = now(), end_reason = 'call_recorded', ended_by_id = ${access.userId}, ended_by_email = ${userEmail}
          WHERE application_id = ${id} AND ended_at IS NULL
        `);
      } catch (bookingErr: any) {
        console.error("[verification] Booking close failed:", bookingErr?.message || bookingErr);
      }
    }

    // "We tried to call you" SMS: new no-answer calls only (not corrections),
    // at most one a day per applicant. Never blocks or fails the response.
    if (a.attemptResult === "no_answer" && !a.correctsId) {
      try {
        const [target] = rowsOf(await db.execute(sql`
          SELECT id, first_name AS "firstName", phone FROM applications WHERE id = ${id}
        `));
        if (target) sendMissedCallSms(target, { actorId: access.userId, actorEmail: userEmail });
      } catch (smsErr: any) {
        console.error("[verification] Missed-call SMS lookup failed:", smsErr?.message || smsErr);
      }
    }

    return res.status(201).json({ attempt: presentAttempt(inserted, access) });
  } catch (err: any) {
    // idx_application_verifications_corrects: someone corrected this call at the same moment.
    if (err?.code === "23505") {
      return res.status(409).json({ error: "That call has already been corrected. Refresh to see the newer record." });
    }
    console.error("[verification] Record call error:", err?.message || err);
    return res.status(500).json({ error: "The call could not be saved. Please try again." });
  }
});

// ── Live phone test (utils/phoneTest.ts; the applicant's side is routes/phoneTest.ts) ──

const phoneTestSelection = sql`
  t.id, t.code, t.word, t.answers, t.started_by_id AS "startedById",
  ${isoUtc(sql`t.created_at`)} AS "createdAt", ${isoUtc(sql`t.expires_at`)} AS "expiresAt",
  ${isoUtc(sql`t.opened_at`)} AS "openedAt", ${isoUtc(sql`t.submitted_at`)} AS "submittedAt",
  ${isoUtc(sql`t.cancelled_at`)} AS "cancelledAt",
  (t.expires_at > now()) AS "active",
  EXTRACT(EPOCH FROM (t.submitted_at - t.opened_at))::int AS "secondsToSend",
  a.first_name AS "firstName", a.last_name AS "lastName", a.lga AS "applicantLga"`;

// The code is shown only to whoever started the test (or an admin) and only
// while it can still be used. The applicant's own name and LGA never leave
// here; only whether the answers match them.
function presentPhoneTest(row: any, access: Extract<Access, { ok: true }>) {
  const mine = !!access.userId && row.startedById === access.userId;
  const status = row.submittedAt ? "submitted" : row.cancelledAt ? "cancelled" : !row.active ? "expired" : row.openedAt ? "opened" : "waiting";
  const answers = fromJson<PhoneTestAnswers>(row.answers);
  return {
    id: row.id,
    status,
    code: status === "waiting" || status === "opened" ? (mine || access.role === "admin" ? row.code : null) : null,
    word: row.word,
    startedByMe: mine,
    createdAt: row.createdAt,
    expiresAt: row.expiresAt,
    openedAt: row.openedAt,
    submittedAt: row.submittedAt,
    secondsToSend: row.secondsToSend,
    answers,
    checks: answers
      ? compareAnswers(answers, { firstName: row.firstName, lastName: row.lastName, lga: row.applicantLga }, row.word)
      : null,
    deviceLabel: answers ? PHONE_TEST.deviceOptions.find((d) => d.id === answers.device)?.label || answers.device : null,
  };
}

async function latestPhoneTest(id: string) {
  const [row] = rowsOf(await db.execute(sql`
    SELECT ${phoneTestSelection}
    FROM verification_phone_tests t
    JOIN applications a ON a.id = t.application_id
    WHERE t.application_id = ${id}
    ORDER BY t.created_at DESC
    LIMIT 1
  `));
  return row ?? null;
}

router.post("/applications/:id/phone-test", async (req: Request, res: Response) => {
  const access = await resolveAccess(req, "all");
  if (!access.ok) return res.status(access.httpStatus).json({ error: access.error });
  if (!access.userId) return res.status(403).json({ error: "Access denied." });

  const notFound = () => res.status(404).json({ error: "Applicant not found." });
  const id = req.params.id;
  if (!UUID.test(id)) return notFound();

  try {
    if (!(await inScope(access, id))) return notFound();

    const blocked = await bookedByOther(access, id);
    if (blocked) return lockedResponse(res, blocked);

    try {
      await logAccess({ userId: access.userId, role: access.role, action: "phone_test", applicationId: id });
    } catch (logErr: any) {
      console.error("[verification] Access log error:", logErr?.message || logErr);
      return res.status(500).json({ error: "The phone test could not be started. Please try again." });
    }

    // Only one live test per applicant: starting a new one cancels the old.
    await db.execute(sql`
      UPDATE verification_phone_tests SET cancelled_at = now()
      WHERE application_id = ${id} AND cancelled_at IS NULL AND submitted_at IS NULL AND expires_at > now()
    `);

    // A code must not match another live test. Collisions are rare (a few live
    // tests among a million codes); try a few times.
    const userEmail = (req.headers["x-user-email"] as string | undefined) || null;
    for (let i = 0; i < 8; i++) {
      const code = newCode();
      const [taken] = rowsOf(await db.execute(sql`
        SELECT 1 FROM verification_phone_tests
        WHERE code = ${code} AND cancelled_at IS NULL AND submitted_at IS NULL
          AND expires_at + make_interval(mins => ${PHONE_TEST.submitGraceMinutes}::int) > now()
        LIMIT 1
      `));
      if (taken) continue;
      await db.execute(sql`
        INSERT INTO verification_phone_tests (application_id, started_by_id, started_by_email, code, word, expires_at)
        VALUES (${id}, ${access.userId}, ${userEmail}, ${code}, ${randomWord()},
                now() + make_interval(mins => ${PHONE_TEST.expiresMinutes}::int))
      `);
      const row = await latestPhoneTest(id);
      return res.status(201).json({ test: presentPhoneTest(row, access) });
    }
    return res.status(503).json({ error: "Couldn't make a free code. Please try again." });
  } catch (err: any) {
    console.error("[verification] Phone test start error:", err?.message || err);
    return res.status(500).json({ error: "The phone test could not be started. Please try again." });
  }
});

// Polled by the call form every few seconds while a test is live, so reads
// are not written to the access log (starting a test is).
router.get("/applications/:id/phone-test", async (req: Request, res: Response) => {
  const access = await resolveAccess(req, "all");
  if (!access.ok) return res.status(access.httpStatus).json({ error: access.error });

  const notFound = () => res.status(404).json({ error: "Applicant not found." });
  const id = req.params.id;
  if (!UUID.test(id)) return notFound();

  try {
    if (!(await inScope(access, id))) return notFound();
    const locked = await bookedByOther(access, id);
    if (locked) return lockedResponse(res, locked);
    const row = await latestPhoneTest(id);
    res.setHeader("Cache-Control", "no-store");
    return res.json({ test: row ? presentPhoneTest(row, access) : null });
  } catch (err: any) {
    console.error("[verification] Phone test read error:", err?.message || err);
    return res.status(500).json({ error: "The phone test could not be loaded." });
  }
});

// ── Call bookings (utils/verificationBooking.ts) ──

// Book a call time, or rebook it (the verifier who has the applicant, or an
// admin). A rebook needs rebookCategory and rebookNote, saved on the old row.
// The booking always goes to the verifier who has the applicant: an admin
// booking or rebooking does it on their behalf.
router.post("/applications/:id/booking", async (req: Request, res: Response) => {
  const access = await resolveAccess(req, "all");
  if (!access.ok) return res.status(access.httpStatus).json({ error: access.error });
  if (!access.userId) return res.status(403).json({ error: "Access denied." });

  const notFound = () => res.status(404).json({ error: "Applicant not found." });
  const id = req.params.id;
  if (!UUID.test(id)) return notFound();

  const checked = validateBookingBody(req.body);
  if (!checked.ok) return res.status(400).json({ error: checked.error });
  const userEmail = (req.headers["x-user-email"] as string | undefined) || null;

  try {
    if (!(await inScope(access, id))) return notFound();

    // Looked up before the transaction so a slow user-service doesn't hold locks.
    const firstName = await callerFirstName(req);

    try {
      await logAccess({ userId: access.userId, role: access.role, action: "booking", applicationId: id });
    } catch (logErr: any) {
      console.error("[verification] Access log error:", logErr?.message || logErr);
      return res.status(500).json({ error: "The booking could not be saved. Please try again." });
    }

    const outcome = await db.transaction(async (tx) => {
      // Close bookings whose time passed long ago, so they don't block.
      await tx.execute(sql`
        UPDATE verification_bookings b SET ended_at = now(), end_reason = 'lapsed'
        WHERE b.application_id = ${id} AND b.ended_at IS NULL AND NOT (${liveBooking})
      `);
      const [current] = rowsOf(await tx.execute(sql`
        SELECT id, verifier_id AS "verifierId", verifier_email AS "verifierEmail", verifier_first_name AS "verifierFirstName"
        FROM verification_bookings
        WHERE application_id = ${id} AND ended_at IS NULL
        FOR UPDATE
      `));
      // Who has the applicant: the live booking, or a booked call already done.
      const holder = current ?? (await lockHolderOf(id, tx));
      if (holder && holder.verifierId !== access.userId && access.role !== "admin") {
        return { result: "conflict" as const, holder: holder.verifierFirstName as string | null };
      }
      if (current && !(checked.rebookCategory && checked.rebookNote && checked.rebookNote.length >= 3)) {
        return { result: "needs_reason" as const, holder: null };
      }
      if (current) {
        await tx.execute(sql`
          UPDATE verification_bookings
          SET ended_at = now(), end_reason = 'moved', ended_by_id = ${access.userId}, ended_by_email = ${userEmail},
              rebook_category = ${checked.rebookCategory}, rebook_note = ${checked.rebookNote}
          WHERE id = ${current.id}
        `);
      }
      await tx.execute(sql`
        INSERT INTO verification_bookings (
          application_id, verifier_id, verifier_email, verifier_first_name, slot_at, note, created_by_id, created_by_email, replaces_id
        ) VALUES (
          ${id}, ${holder ? holder.verifierId : access.userId}, ${holder ? holder.verifierEmail : userEmail},
          ${holder ? holder.verifierFirstName : firstName},
          ${checked.slotAt.toISOString()}::timestamptz AT TIME ZONE 'UTC', ${checked.note},
          ${access.userId}, ${userEmail}, ${current ? current.id : null}::uuid
        )
      `);
      return { result: "ok" as const, holder: null };
    });

    if (outcome.result === "conflict") {
      return res.status(409).json({ error: lockMessage(outcome.holder), code: "booked_by_colleague" });
    }
    if (outcome.result === "needs_reason") {
      return res.status(400).json({
        error: "This call is already booked. To rebook it, choose why and add a short note.",
        code: "rebook_reason_required",
      });
    }

    const [row] = await db
      .select({ id: applications.id, ...bookingColumns })
      .from(applications)
      .where(eq(applications.id, id))
      .limit(1);
    return res.status(201).json(presentBooking(row, access));
  } catch (err: any) {
    // idx_verification_bookings_live: someone booked at the same moment.
    if (err?.code === "23505") return res.status(409).json({ error: "A colleague booked this applicant a moment ago. Refresh to see it." });
    console.error("[verification] Booking error:", err?.message || err);
    return res.status(500).json({ error: "The booking could not be saved. Please try again." });
  }
});

router.post("/applications/:id/booking/cancel", async (req: Request, res: Response) => {
  const access = await resolveAccess(req, "all");
  if (!access.ok) return res.status(access.httpStatus).json({ error: access.error });
  if (!access.userId) return res.status(403).json({ error: "Access denied." });

  const notFound = () => res.status(404).json({ error: "Applicant not found." });
  const id = req.params.id;
  if (!UUID.test(id)) return notFound();

  const reason = typeof req.body?.reason === "string" ? req.body.reason.trim().slice(0, 300) || null : null;
  const userEmail = (req.headers["x-user-email"] as string | undefined) || null;

  try {
    if (!(await inScope(access, id))) return notFound();
    const booking = await liveBookingOf(id);
    if (!booking) return res.status(404).json({ error: "There is no booking to cancel." });
    if (access.role !== "admin" && booking.verifierId !== access.userId) {
      return res.status(403).json({ error: "Only the verifier who booked (or an admin) can cancel this booking." });
    }

    await logAccess({ userId: access.userId, role: access.role, action: "booking", applicationId: id });
    await db.execute(sql`
      UPDATE verification_bookings
      SET ended_at = now(), end_reason = 'cancelled', ended_by_id = ${access.userId}, ended_by_email = ${userEmail},
          cancel_reason = ${reason}
      WHERE id = ${booking.id} AND ended_at IS NULL
    `);
    return res.json({ booking: null });
  } catch (err: any) {
    console.error("[verification] Booking cancel error:", err?.message || err);
    return res.status(500).json({ error: "The booking could not be cancelled. Please try again." });
  }
});

// Set the applicant's preferred training site, as agreed on the call.
// Body: { siteId, expectedSiteId, note? }. siteId must be in
// config/verification-sites.json; the application must be in an editable
// status (pending or shortlisted: on approval the site is copied to the
// user's account, so later changes would not reach it). expectedSiteId is
// the site the page showed: if it changed since, 409 code "stale".
// The update and its application_site_changes row are written together.
router.put("/applications/:id/training-site", async (req: Request, res: Response) => {
  const access = await resolveAccess(req, "all");
  if (!access.ok) return res.status(access.httpStatus).json({ error: access.error });
  if (!access.userId) return res.status(403).json({ error: "Access denied." });

  const notFound = () => res.status(404).json({ error: "Applicant not found." });
  const id = req.params.id;
  if (!UUID.test(id)) return notFound();

  const checked = validateSiteChange(req.body);
  if (!checked.ok) return res.status(400).json({ error: checked.error });
  const body = checked.value;
  const userEmail = (req.headers["x-user-email"] as string | undefined) || null;

  try {
    if (!(await inScope(access, id))) return notFound();

    const blocked = await bookedByOther(access, id);
    if (blocked) return lockedResponse(res, blocked);

    try {
      await logAccess({ userId: access.userId, role: access.role, action: "site_change", applicationId: id });
    } catch (logErr: any) {
      console.error("[verification] Access log error:", logErr?.message || logErr);
      return res.status(500).json({ error: "The training site could not be saved. Please try again." });
    }

    const outcome = await db.transaction(async (tx) => {
      const [current] = rowsOf(await tx.execute(sql`
        SELECT status, training_site_id AS "siteId"
        FROM applications
        WHERE id = ${id} AND is_deleted = false
        FOR UPDATE
      `));
      if (!current) return { result: "not_found" as const };
      if (!siteEditable(current.status)) return { result: "not_editable" as const, status: current.status as string };
      const currentSite: string | null = current.siteId || null;
      if (currentSite !== body.expectedSiteId) return { result: "stale" as const, siteId: currentSite };
      if (currentSite === body.siteId) return { result: "unchanged" as const, siteId: currentSite };

      await tx.execute(sql`
        UPDATE applications SET training_site_id = ${body.siteId}, updated_at = now()
        WHERE id = ${id}
      `);
      await tx.execute(sql`
        INSERT INTO application_site_changes (
          application_id, old_site_id, new_site_id, changed_by_id, changed_by_email, changed_by_role, note
        ) VALUES (
          ${id}, ${currentSite}, ${body.siteId}, ${access.userId}, ${userEmail}, ${access.role}, ${body.note}
        )
      `);
      return { result: "changed" as const, siteId: body.siteId };
    });

    if (outcome.result === "not_found") return notFound();
    if (outcome.result === "not_editable") {
      return res.status(409).json({
        error: "This applicant's site can't be changed here any more. Ask an admin.",
        code: "site_not_editable",
        status: outcome.status,
      });
    }
    if (outcome.result === "stale") {
      return res.status(409).json({
        error: "Someone changed this applicant's training site a moment ago. The page will show the new site.",
        code: "stale",
        trainingSiteId: outcome.siteId,
      });
    }

    const siteChanges = (await siteChangesOf(id)).map((c) => presentSiteChange(c, access));
    return res.json({
      trainingSiteId: outcome.siteId,
      changed: outcome.result === "changed",
      siteChanges,
    });
  } catch (err: any) {
    console.error("[verification] Training site error:", err?.message || err);
    return res.status(500).json({ error: "The training site could not be saved. Please try again." });
  }
});

// Admin: release the applicant from the verifier who has them, e.g. the
// verifier left or the applicant needs someone else. Ends any live booking
// ("released") and marks every booking row released, so nobody holds the
// applicant until someone books them again. Body: { reason } (required).
router.post("/applications/:id/booking/release", async (req: Request, res: Response) => {
  const access = await resolveAccess(req, "all");
  if (!access.ok) return res.status(access.httpStatus).json({ error: access.error });
  if (access.role !== "admin" || !access.userId) return res.status(403).json({ error: "Only an admin can release an applicant." });

  const notFound = () => res.status(404).json({ error: "Applicant not found." });
  const id = req.params.id;
  if (!UUID.test(id)) return notFound();

  const reason = typeof req.body?.reason === "string" ? req.body.reason.trim().slice(0, 300) : "";
  if (reason.length < 3) return res.status(400).json({ error: "Say why the applicant is being released." });
  const userEmail = (req.headers["x-user-email"] as string | undefined) || null;

  try {
    if (!(await inScope(access, id))) return notFound();
    const holder = await lockHolderOf(id);
    if (!holder) return res.status(404).json({ error: "No verifier has this applicant." });

    await logAccess({ userId: access.userId, role: access.role, action: "booking", applicationId: id });
    await db.transaction(async (tx) => {
      await tx.execute(sql`
        UPDATE verification_bookings
        SET ended_at = now(), end_reason = 'released', ended_by_id = ${access.userId}, ended_by_email = ${userEmail},
            cancel_reason = ${reason}
        WHERE application_id = ${id} AND ended_at IS NULL
      `);
      await tx.execute(sql`
        UPDATE verification_bookings
        SET released_at = now(), released_by_id = ${access.userId}, released_by_email = ${userEmail}, release_reason = ${reason}
        WHERE application_id = ${id} AND released_at IS NULL
      `);
    });
    return res.json({ released: true });
  } catch (err: any) {
    console.error("[verification] Booking release error:", err?.message || err);
    return res.status(500).json({ error: "The applicant could not be released. Please try again." });
  }
});

// Admin: bookings per verifier, by email (Lagos dates). Counts only.
router.get("/bookings/summary", async (req: Request, res: Response) => {
  const role = String(req.headers["x-user-role"] || "").toLowerCase();
  if (role !== "admin") return res.status(403).json({ error: "Access denied." });

  try {
    const lagosDate = (col: SQL) => sql`((${col}) + interval '1 hour')::date`;
    const today = lagosDate(sql`now() AT TIME ZONE 'UTC'`);
    const notWithdrawn = sql`COALESCE(b.end_reason, '') NOT IN ('moved', 'cancelled')`;
    const rows = rowsOf(await db.execute(sql`
      SELECT LOWER(b.verifier_email) AS "email",
        count(*) FILTER (WHERE ${liveBooking})::int AS "live",
        count(*) FILTER (WHERE ${notWithdrawn} AND ${lagosDate(sql`b.slot_at`)} = ${today})::int AS "today",
        count(*) FILTER (WHERE ${notWithdrawn} AND ${lagosDate(sql`b.slot_at`)} BETWEEN ${today} AND ${today} + 6)::int AS "next7Days",
        count(*) FILTER (WHERE b.end_reason = 'call_recorded')::int AS "completed",
        count(*) FILTER (WHERE b.end_reason = 'lapsed' OR (b.ended_at IS NULL AND NOT (${liveBooking})))::int AS "lapsed",
        count(*) FILTER (WHERE b.end_reason = 'moved')::int AS "rebooked",
        count(DISTINCT b.application_id) FILTER (WHERE ${holdsLock})::int AS "holding"
      FROM verification_bookings b
      WHERE b.verifier_email IS NOT NULL
      GROUP BY LOWER(b.verifier_email)
    `));
    res.setHeader("Cache-Control", "no-store");
    return res.json({ verifiers: rows, lapseHoursAfterSlot: BOOKING.lapseHoursAfterSlot });
  } catch (err: any) {
    console.error("[verification] Booking summary error:", err?.message || err);
    return res.status(500).json({ error: "The booking summary could not be loaded." });
  }
});

export default router;
