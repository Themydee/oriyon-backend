// src/messaging/applicantMessages.ts
//
// Messages to applicants (T10), and the log of every one of them:
//
//   - status SMS     after an admin changes the status (PATCH, rescue)
//   - missed-call SMS after a verifier logs a "no answer" call (at most one a day)
//   - direct / bulk email: only logged here; notifications-service sends them
//
// The SMS wording comes from src/config/messaging-templates.json. Nothing is
// sent while that file says confirmed: false; the message is logged as
// skipped (not_confirmed) instead, so admins can see what would have gone.
// Without Termii credentials the sandbox provider is used: nothing leaves the
// server and the row says skipped (test_mode).
//
// Sending never throws into the caller: the status change or the call record
// has already been saved, and a failed SMS must not undo or fail it.

import { sql } from "drizzle-orm";
import { z } from "zod";
import { db } from "../index";
import { getMessagingProvider } from "./index";
import { normalizeNigerianPhone, maskPhoneNumber } from "../utils/phone";
import templatesFile from "../config/messaging-templates.json";
import type { DeliveryReceipt } from "./types";

// ── Config ──────────────────────────────────────────────────────────────────

const SMS_STATUSES = ["shortlisted", "approved", "rejection_review", "rejected"] as const;
type SmsStatus = (typeof SMS_STATUSES)[number];

const smsTemplate = z.object({ enabled: z.boolean(), text: z.string().min(1).max(459) });

const configSchema = z.object({
  version: z.string().min(1).max(50),
  confirmed: z.boolean(),
  optOutLine: z.string().max(60),
  statusSms: z.object({
    shortlisted: smsTemplate,
    approved: smsTemplate,
    rejection_review: smsTemplate,
    rejected: smsTemplate,
  }),
  missedCall: smsTemplate.extend({
    officialNumber: z.string().min(1).max(40),
    callHours: z.string().min(1).max(60),
  }),
});

type MessagingConfig = z.infer<typeof configSchema>;

// A broken file turns applicant SMS off (logged at start-up); it never stops the service.
const CONFIG: MessagingConfig | null = (() => {
  const parsed = configSchema.safeParse(templatesFile);
  if (!parsed.success) {
    console.error("[applicant-messages] config/messaging-templates.json is invalid; applicant SMS is OFF:", parsed.error.flatten());
    return null;
  }
  const c = parsed.data;
  if (!c.confirmed) {
    console.warn(`[applicant-messages] Wording ${c.version} is not confirmed; applicant SMS will be logged as skipped, not sent.`);
  }
  return c;
})();

const isPlaceholder = (v: string) => /placeholder/i.test(v);

function render(text: string, vars: Record<string, string>): string {
  return text.replace(/\{(\w+)\}/g, (whole, key) => (key in vars ? vars[key] : whole));
}

function withOptOut(text: string): string {
  const line = CONFIG?.optOutLine?.trim();
  return line ? `${text.trim()} ${line}` : text.trim();
}

function cleanName(name: string | null | undefined): string {
  const first = String(name || "").trim().split(/\s+/)[0] || "";
  return first.slice(0, 30) || "there";
}

// ── Helpers ─────────────────────────────────────────────────────────────────

const rowsOf = (r: any): any[] => (Array.isArray(r) ? r : r?.rows ?? []);

export function maskEmail(email: string | null | undefined): string | null {
  if (!email) return null;
  const [user, domain] = String(email).split("@");
  if (!domain) return "***";
  return `${user.slice(0, 2)}***@${domain}`;
}

// Nigerian date (UTC+1, no daylight saving) for "one a day".
function lagosDate(): string {
  return new Date(Date.now() + 60 * 60 * 1000).toISOString().slice(0, 10);
}

export interface Actor {
  actorId?: string | null;
  actorEmail?: string | null;
}

interface SmsTarget {
  id: string;
  firstName: string | null;
  phone: string | null;
}

type SkipReason = "not_confirmed" | "opted_out" | "invalid_phone" | "test_mode" | "placeholder";

// Claims the dedupe key. Returns the row id, or null when the same message
// was already handled (a retry or a second click).
async function claim(row: {
  applicationId: string;
  template: string;
  dedupeKey: string;
  recipientMasked: string | null;
  statusLogId?: string | null;
  actor?: Actor;
}): Promise<string | null> {
  const [inserted] = rowsOf(await db.execute(sql`
    INSERT INTO applicant_messages (
      application_id, channel, template, dedupe_key, recipient_masked, status, status_log_id, sent_by_id, sent_by_email
    ) VALUES (
      ${row.applicationId}, 'sms', ${row.template}, ${row.dedupeKey}, ${row.recipientMasked}, 'queued',
      ${row.statusLogId ?? null}::uuid, ${row.actor?.actorId ?? null}, ${row.actor?.actorEmail ?? null}
    )
    ON CONFLICT (dedupe_key) WHERE dedupe_key IS NOT NULL DO NOTHING
    RETURNING id
  `));
  return inserted?.id ?? null;
}

async function finish(
  id: string,
  result: { status: "sent" | "failed" | "skipped"; skipReason?: SkipReason; provider?: string; providerMessageId?: string; error?: string }
): Promise<void> {
  await db.execute(sql`
    UPDATE applicant_messages SET
      status = ${result.status},
      skip_reason = ${result.skipReason ?? null},
      provider = ${result.provider ?? null},
      provider_message_id = ${result.providerMessageId ?? null},
      error = ${result.error ? result.error.slice(0, 500) : null},
      updated_at = now()
    WHERE id = ${id}
  `);
}

async function sendSms(opts: {
  target: SmsTarget;
  template: "status_shortlisted" | "status_approved" | "status_rejection_review" | "status_rejected" | "missed_call";
  templateId: "APP-STATUS" | "APP-MISSED-CALL";
  dedupeKey: string;
  text: string;
  statusLogId?: string | null;
  actor?: Actor;
  placeholder?: boolean;
}): Promise<void> {
  const { target } = opts;
  const phone = normalizeNigerianPhone(target.phone);
  const rowId = await claim({
    applicationId: target.id,
    template: opts.template,
    dedupeKey: opts.dedupeKey,
    recipientMasked: phone ? maskPhoneNumber(phone) : null,
    statusLogId: opts.statusLogId,
    actor: opts.actor,
  });
  if (!rowId) return; // already handled

  if (!CONFIG?.confirmed) return finish(rowId, { status: "skipped", skipReason: "not_confirmed" });
  if (opts.placeholder) return finish(rowId, { status: "skipped", skipReason: "placeholder" });
  if (!phone) return finish(rowId, { status: "skipped", skipReason: "invalid_phone" });

  // Read the opt-out now, not from the caller's copy: a STOP may have just arrived.
  const [current] = rowsOf(await db.execute(sql`
    SELECT sms_opted_out AS "optedOut" FROM applications WHERE id = ${target.id}
  `));
  if (current?.optedOut) return finish(rowId, { status: "skipped", skipReason: "opted_out" });

  const provider = getMessagingProvider();
  const result = await provider.send({
    to: phone,
    message: withOptOut(opts.text),
    templateId: opts.templateId,
    channel: "sms",
    applicationId: target.id,
  });

  if (provider.name === "sandbox") {
    return finish(rowId, { status: "skipped", skipReason: "test_mode", provider: provider.name, providerMessageId: result.messageId });
  }
  return finish(rowId, {
    status: result.success ? "sent" : "failed",
    provider: result.provider,
    providerMessageId: result.success ? result.messageId : undefined,
    error: result.success ? undefined : result.error,
  });
}

function safely(label: string, work: () => Promise<void>): void {
  work().catch((err) => console.error(`[applicant-messages] ${label} failed:`, err?.message || err));
}

// ── Status SMS ──────────────────────────────────────────────────────────────

// Call after the status change is saved and its events are published.
// statusLogId comes from logStatusChanges and makes the send happen once.
export function sendStatusSms(target: SmsTarget, toStatus: string, statusLogId: string | undefined, actor: Actor): void {
  if (!CONFIG || !statusLogId) return;
  if (!(SMS_STATUSES as readonly string[]).includes(toStatus)) return;
  const status = toStatus as SmsStatus;
  const tpl = CONFIG.statusSms[status];
  if (!tpl.enabled) return; // switched off for this status: nothing to log

  safely(`status SMS (${status}) for ${target.id}`, () =>
    sendSms({
      target,
      template: `status_${status}`,
      templateId: "APP-STATUS",
      dedupeKey: `status:${statusLogId}`,
      text: render(tpl.text, { firstName: cleanName(target.firstName) }),
      statusLogId,
      actor,
    })
  );
}

// ── Missed-call SMS ─────────────────────────────────────────────────────────

// Call after a verifier records a "no answer" call. At most one per applicant
// per (Nigerian) day, however many calls are logged.
export function sendMissedCallSms(target: SmsTarget, actor: Actor): void {
  if (!CONFIG) return;
  const tpl = CONFIG.missedCall;
  if (!tpl.enabled) return;

  safely(`missed-call SMS for ${target.id}`, () =>
    sendSms({
      target,
      template: "missed_call",
      templateId: "APP-MISSED-CALL",
      dedupeKey: `missed_call:${target.id}:${lagosDate()}`,
      text: render(tpl.text, {
        firstName: cleanName(target.firstName),
        officialNumber: tpl.officialNumber,
        callHours: tpl.callHours,
      }),
      placeholder: isPlaceholder(tpl.officialNumber) || isPlaceholder(tpl.callHours),
      actor,
    })
  );
}

// ── Email log ───────────────────────────────────────────────────────────────

// Email is sent by notifications-service from a queued event, so "queued" is
// all this service knows. Logged in chunks for bulk sends.
export async function logQueuedEmails(
  rows: Array<{ applicationId: string; email: string | null }>,
  opts: { template: "direct_email" | "bulk_email"; subject: string; batchId?: string | null; actor: Actor }
): Promise<void> {
  const CHUNK = 500;
  for (let i = 0; i < rows.length; i += CHUNK) {
    const values = rows.slice(i, i + CHUNK).map(
      (r) => sql`(
        ${r.applicationId}, 'email', ${opts.template}, ${opts.batchId ?? null}::uuid, ${maskEmail(r.email)},
        ${opts.subject.slice(0, 255)}, 'queued', ${opts.actor.actorId ?? null}, ${opts.actor.actorEmail ?? null}
      )`
    );
    await db.execute(sql`
      INSERT INTO applicant_messages (
        application_id, channel, template, batch_id, recipient_masked, subject, status, sent_by_id, sent_by_email
      ) VALUES ${sql.join(values, sql`, `)}
    `);
  }
}

// ── Inbound: STOP and delivery receipts ─────────────────────────────────────

export function isStopReply(text: string | null | undefined): boolean {
  const t = String(text || "").trim().toUpperCase();
  return t === "STOP" || t === "OPT OUT" || t === "UNSUBSCRIBE";
}

// Opts out every (not deleted) application with this phone number.
// Returns how many were changed.
export async function optOutApplicantsByPhone(rawPhone: string): Promise<number> {
  const phone = normalizeNigerianPhone(rawPhone);
  if (!phone) return 0;
  const last10 = phone.replace(/\D/g, "").slice(-10);
  if (last10.length < 10) return 0;

  // applications.phone is stored as typed, so narrow by the last 10 digits in
  // SQL and compare the normalised numbers here.
  const candidates = rowsOf(await db.execute(sql`
    SELECT id, phone FROM applications
    WHERE is_deleted = false AND sms_opted_out = false
      AND regexp_replace(phone, '\\D', '', 'g') LIKE ${"%" + last10}
    LIMIT 20
  `));
  const ids = candidates.filter((c) => normalizeNigerianPhone(c.phone) === phone).map((c) => c.id as string);
  if (ids.length === 0) return 0;

  await db.execute(sql`
    UPDATE applications SET sms_opted_out = true, sms_opted_out_at = now()
    WHERE id IN (${sql.join(ids.map((id) => sql`${id}::uuid`), sql`, `)})
  `);
  console.log(`[applicant-messages] ${maskPhoneNumber(phone)} replied STOP; ${ids.length} application(s) opted out of SMS.`);
  return ids.length;
}

// Returns true when the receipt belongs to an applicant message.
export async function applyDeliveryReceipt(receipt: DeliveryReceipt): Promise<boolean> {
  if (!receipt.messageId) return false;
  const status = receipt.status === "delivered" ? "delivered" : receipt.status === "failed" ? "failed" : null;
  const updated = rowsOf(await db.execute(sql`
    UPDATE applicant_messages SET
      status = COALESCE(${status}, status),
      delivered_at = CASE WHEN ${status} = 'delivered' THEN now() ELSE delivered_at END,
      updated_at = now()
    WHERE provider_message_id = ${String(receipt.messageId)} AND channel = 'sms'
    RETURNING id
  `));
  return updated.length > 0;
}

// ── Read ────────────────────────────────────────────────────────────────────

export async function listApplicantMessages(applicationId: string) {
  const rows = rowsOf(await db.execute(sql`
    SELECT id, channel, template, status, skip_reason AS "skipReason", recipient_masked AS "recipient",
      subject, provider, error, sent_by_email AS "sentBy", batch_id AS "batchId",
      to_char(created_at, 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS "createdAt",
      to_char(delivered_at, 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS "deliveredAt"
    FROM applicant_messages
    WHERE application_id = ${applicationId}
    ORDER BY created_at DESC
    LIMIT 100
  `));
  const [opt] = rowsOf(await db.execute(sql`
    SELECT sms_opted_out AS "smsOptedOut",
      to_char(sms_opted_out_at, 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS "smsOptedOutAt"
    FROM applications WHERE id = ${applicationId}
  `));
  return {
    messages: rows,
    smsOptedOut: !!opt?.smsOptedOut,
    smsOptedOutAt: opt?.smsOptedOutAt ?? null,
    wording: CONFIG ? { version: CONFIG.version, confirmed: CONFIG.confirmed } : null,
  };
}
