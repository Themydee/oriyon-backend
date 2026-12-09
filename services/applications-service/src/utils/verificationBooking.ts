// src/utils/verificationBooking.ts
//
// Call bookings: a verifier books a time agreed with the applicant (by SMS or
// WhatsApp). While a booking is live, only that verifier (or an admin) may
// record calls or start a phone test for the applicant, and no one else can
// book them. Rules in config/verification-booking.json.
//
// verification_bookings rows are never deleted. Moving a booking ends the old
// row ("moved") and adds a new one pointing back at it (replaces_id).
//
//   live       ended_at IS NULL and the slot was less than lapseHoursAfterSlot ago
//   lapsed     ended_at IS NULL but the slot is older than that (closed with
//              end_reason "lapsed" the next time someone books)
//   ended      end_reason: call_recorded | cancelled | moved | lapsed

import { sql, SQL } from "drizzle-orm";
import { z } from "zod";
import configFile from "../config/verification-booking.json";
import { applications } from "../db/schema";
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

const liveFor = (column: SQL) => sql`(
  SELECT ${column} FROM verification_bookings b
  WHERE b.application_id = ${applications.id} AND ${liveBooking}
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
};

export const BOOKING_FILTERS = ["mine", "booked", "unbooked"] as const;
export type BookingFilter = (typeof BOOKING_FILTERS)[number];

export function parseBookingFilter(raw: unknown): { ok: true; value: BookingFilter | null } | { ok: false; error: string } {
  const s = String(raw ?? "").trim().toLowerCase();
  if (!s || s === "all") return { ok: true, value: null };
  if ((BOOKING_FILTERS as readonly string[]).includes(s)) return { ok: true, value: s as BookingFilter };
  return { ok: false, error: `booking must be "all" or one of: ${BOOKING_FILTERS.join(", ")}.` };
}

export function bookingCondition(filter: BookingFilter, userId: string | null): SQL {
  const exists = (extra: SQL = sql``) =>
    sql`EXISTS (SELECT 1 FROM verification_bookings b WHERE b.application_id = ${applications.id} AND ${liveBooking} ${extra})`;
  if (filter === "mine") return userId ? exists(sql`AND b.verifier_id = ${userId}`) : sql`false`;
  if (filter === "booked") return exists();
  return sql`NOT ${exists()}`;
}

// Admins see the booker's name and email; verifiers see "You" or the
// colleague's first name ("A colleague" if it isn't known). Strips the raw
// booking columns from the row.
export function presentBooking<T extends Record<string, any>>(row: T, viewer: { role: string; userId: string | null }) {
  const { bookingId, bookingSlotAt, bookingVerifierId, bookingVerifierEmail, bookingVerifierName, bookingNote, ...rest } = row;
  if (!bookingId) return { ...rest, booking: null };
  const mine = !!viewer.userId && bookingVerifierId === viewer.userId;
  const name = (bookingVerifierName as string | null) || null;
  const adminLabel = [name, bookingVerifierEmail || (name ? null : bookingVerifierId)].filter(Boolean).join(" · ") || "Unknown";
  return {
    ...rest,
    booking: {
      id: bookingId as string,
      slotAt: bookingSlotAt as string,
      bookedByMe: mine,
      bookedBy: viewer.role === "admin" ? adminLabel : mine ? "You" : name || "A colleague",
      // The booker's first name for messages ("Aisha has booked..."); null if unknown.
      bookedByName: name,
      // The note is for whoever booked and admins.
      note: mine || viewer.role === "admin" ? (bookingNote as string | null) : null,
      canChange: mine || viewer.role === "admin",
    },
  };
}

const bookingBodySchema = z.object({
  slotAt: z.string().datetime({ offset: true }),
  note: z.string().max(300).optional(),
});

export function validateBookingBody(body: unknown): { ok: true; slotAt: Date; note: string | null } | { ok: false; error: string } {
  const parsed = bookingBodySchema.safeParse(body);
  if (!parsed.success) return { ok: false, error: "Choose a valid date and time for the call." };
  const slotAt = new Date(parsed.data.slotAt);
  const now = Date.now();
  if (slotAt.getTime() < now - BOOKING.allowPastMinutes * 60000) return { ok: false, error: "The booked time is in the past." };
  if (slotAt.getTime() > now + BOOKING.maxDaysAhead * 86400000) {
    return { ok: false, error: `Bookings can be at most ${BOOKING.maxDaysAhead} days ahead.` };
  }
  return { ok: true, slotAt, note: parsed.data.note?.trim() || null };
}
