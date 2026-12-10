// src/utils/verificationBooking.ts
//
// Call bookings: a verifier books a time agreed with the applicant (by SMS or
// WhatsApp). From then on the applicant is THAT VERIFIER'S ("holds the lock"):
// other verifiers can't open the applicant, see their phone number, call
// history or phone test, record calls or book them. Admins always can.
// Rules in config/verification-booking.json.
//
// The lock is held while the booking is live, and stays after the booked call
// is recorded (end_reason call_recorded). It ends if the booking is cancelled
// or lapses before a call, or when an admin releases the applicant
// (released_at on every row).
//
// verification_bookings rows are never deleted. Rebooking ends the old row
// ("moved", with rebook_category and rebook_note saying why) and adds a new
// one pointing back at it (replaces_id).
//
//   live       ended_at IS NULL and the slot was less than lapseHoursAfterSlot ago
//   lapsed     ended_at IS NULL but the slot is older than that (closed with
//              end_reason "lapsed" the next time someone books)
//   ended      end_reason: call_recorded | cancelled | moved | lapsed | released

import { sql, SQL } from "drizzle-orm";
import { z } from "zod";
import configFile from "../config/verification-booking.json";
import { isoUtc } from "./verificationStatus";

const configSchema = z.object({
  version: z.string().min(1),
  lapseHoursAfterSlot: z.number().int().min(1).max(24 * 14),
  maxDaysAhead: z.number().int().min(1).max(90),
  allowPastMinutes: z.number().int().min(0).max(24 * 60),
});

export const BOOKING = (() => {
  const parsed = configSchema.safeParse(configFile);
  if (!parsed.success) throw new Error(`[booking] config/verification-booking.json is invalid: ${parsed.error.message}`);
  return parsed.data;
})();

// SQL condition: booking row (alias b) is live.
export const liveBooking = sql`b.ended_at IS NULL AND b.slot_at > (now() AT TIME ZONE 'UTC') - make_interval(hours => ${BOOKING.lapseHoursAfterSlot}::int)`;

// The applicant row of the outer query, written out in full on purpose.
// Drizzle (0.31) strips the table name from columns in the selected fields of
// a single-table select, so ${applications.id} inside these subqueries became
// just "id", which Postgres read as the BOOKING's id (b.id): the subqueries
// never matched and every applicant looked unbooked. A raw reference can't be
// rewritten. The list and detail queries select FROM "applications" with no alias.
const APPLICATION_ID = sql.raw(`"applications"."id"`);

// SQL condition: booking row (alias b) gives its verifier the applicant.
export const holdsLock = sql`b.released_at IS NULL AND (b.end_reason = 'call_recorded' OR (${liveBooking}))`;

const liveFor = (column: SQL) => sql`(
  SELECT ${column} FROM verification_bookings b
  WHERE b.application_id = ${APPLICATION_ID} AND ${liveBooking}
  ORDER BY b.created_at DESC LIMIT 1)`;

// The newest row that holds the lock decides who has the applicant.
const lockFor = (column: SQL) => sql`(
  SELECT ${column} FROM verification_bookings b
  WHERE b.application_id = ${APPLICATION_ID} AND ${holdsLock}
  ORDER BY b.created_at DESC LIMIT 1)`;

// Columns added to the verifier list and detail. Turned into a "booking"
// object by presentBooking().
export const bookingColumns = {
  bookingId: liveFor(sql`b.id`),
  bookingSlotAt: liveFor(isoUtc(sql`b.slot_at`)),
  bookingVerifierId: liveFor(sql`b.verifier_id`),
  bookingVerifierEmail: liveFor(sql`b.verifier_email`),
  bookingVerifierName: liveFor(sql`b.verifier_first_name`),
  bookingNote: liveFor(sql`b.note`),
  bookingRebookCount: sql<number>`(
    SELECT count(*)::int FROM verification_bookings b
    WHERE b.application_id = ${APPLICATION_ID} AND b.end_reason = 'moved')`,
  lockVerifierId: lockFor(sql`b.verifier_id`),
  lockVerifierEmail: lockFor(sql`b.verifier_email`),
  lockVerifierName: lockFor(sql`b.verifier_first_name`),
};

export const BOOKING_FILTERS = ["mine", "booked", "unbooked"] as const;
export type BookingFilter = (typeof BOOKING_FILTERS)[number];

export function parseBookingFilter(raw: unknown): { ok: true; value: BookingFilter | null } | { ok: false; error: string } {
  const s = String(raw ?? "").trim().toLowerCase();
  if (!s || s === "all") return { ok: true, value: null };
  if ((BOOKING_FILTERS as readonly string[]).includes(s)) return { ok: true, value: s as BookingFilter };
  return { ok: false, error: `booking must be "all" or one of: ${BOOKING_FILTERS.join(", ")}.` };
}

// "mine" = applicants I hold; "booked" = held by anyone; "unbooked" = held by nobody.
export function bookingCondition(filter: BookingFilter, userId: string | null): SQL {
  const holder = lockFor(sql`b.verifier_id`);
  if (filter === "mine") return userId ? sql`${holder} = ${userId}` : sql`false`;
  if (filter === "booked") return sql`${holder} IS NOT NULL`;
  return sql`${holder} IS NULL`;
}

// What a colleague is told; same wording on the list, detail and call routes.
export function lockMessage(holderFirstName: string | null): string {
  return `${holderFirstName || "A colleague"} has booked this applicant, so only they (or an admin) can open it, call them or record calls.`;
}

export const REBOOK_CATEGORIES = ["applicant_requested", "applicant_unreachable", "verifier_unavailable", "other"] as const;
export type RebookCategory = (typeof REBOOK_CATEGORIES)[number];

// Admins see the booker's name and email; verifiers see "You" or the
// colleague's first name ("A colleague" if it isn't known). Strips the raw
// booking columns from the row.
//   booking    the live booking (time, who), or null
//   lock       who has the applicant, or null
//   lockedOut  true for a verifier when a colleague has the applicant: the
//              phone number is removed and the page must not offer anything
export function presentBooking<T extends Record<string, any>>(row: T, viewer: { role: string; userId: string | null }) {
  const {
    bookingId, bookingSlotAt, bookingVerifierId, bookingVerifierEmail, bookingVerifierName, bookingNote, bookingRebookCount,
    lockVerifierId, lockVerifierEmail, lockVerifierName,
    ...rest
  } = row;
  const isAdmin = viewer.role === "admin";
  const labelFor = (id: unknown, email: unknown, firstName: unknown) => {
    const name = (firstName as string | null) || null;
    const mine = !!viewer.userId && id === viewer.userId;
    if (isAdmin) return [name, email || (name ? null : id)].filter(Boolean).join(" · ") || "Unknown";
    return mine ? "You" : name || "A colleague";
  };

  const lockMine = !!lockVerifierId && !!viewer.userId && lockVerifierId === viewer.userId;
  const lock = lockVerifierId
    ? {
        heldByMe: lockMine,
        heldBy: labelFor(lockVerifierId, lockVerifierEmail, lockVerifierName),
        heldByName: (lockVerifierName as string | null) || null,
      }
    : null;
  const lockedOut = !!lock && !lockMine && !isAdmin;
  const safe = { ...rest, lock, lockedOut };
  // Remove the phone number after building the object: spreading { phone: null }
  // over a row whose phone is a string makes TypeScript type the result never.
  if (lockedOut && "phone" in safe) (safe as Record<string, unknown>).phone = null;

  if (!bookingId) return { ...safe, booking: null };
  const mine = !!viewer.userId && bookingVerifierId === viewer.userId;
  const name = (bookingVerifierName as string | null) || null;
  return {
    ...safe,
    booking: {
      id: bookingId as string,
      slotAt: bookingSlotAt as string,
      bookedByMe: mine,
      bookedBy: labelFor(bookingVerifierId, bookingVerifierEmail, bookingVerifierName),
      // The booker's first name for messages ("Aisha has booked..."); null if unknown.
      bookedByName: name,
      // The note is for whoever booked and admins.
      note: mine || viewer.role === "admin" ? (bookingNote as string | null) : null,
      canChange: mine || isAdmin,
      // How many times this applicant's call has been rebooked (all bookings).
      rebookCount: Number(bookingRebookCount || 0),
    },
  };
}

const bookingBodySchema = z.object({
  slotAt: z.string().datetime({ offset: true }),
  note: z.string().max(300).optional(),
  // Required when the applicant already has a live booking (a rebook).
  rebookCategory: z.enum(REBOOK_CATEGORIES).optional(),
  rebookNote: z.string().max(300).optional(),
});

export function validateBookingBody(
  body: unknown,
):
  | { ok: true; slotAt: Date; note: string | null; rebookCategory: RebookCategory | null; rebookNote: string | null }
  | { ok: false; error: string } {
  const parsed = bookingBodySchema.safeParse(body);
  if (!parsed.success) {
    const badReason = parsed.error.issues.some((i) => i.path[0] === "rebookCategory" || i.path[0] === "rebookNote");
    return { ok: false, error: badReason ? "Choose why the call is being rebooked." : "Choose a valid date and time for the call." };
  }
  const slotAt = new Date(parsed.data.slotAt);
  const now = Date.now();
  if (slotAt.getTime() < now - BOOKING.allowPastMinutes * 60000) return { ok: false, error: "The booked time is in the past." };
  if (slotAt.getTime() > now + BOOKING.maxDaysAhead * 86400000) {
    return { ok: false, error: `Bookings can be at most ${BOOKING.maxDaysAhead} days ahead.` };
  }
  return {
    ok: true,
    slotAt,
    note: parsed.data.note?.trim() || null,
    rebookCategory: parsed.data.rebookCategory ?? null,
    rebookNote: parsed.data.rebookNote?.trim() || null,
  };
}
