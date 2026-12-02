import { createHash } from "crypto";
import { z } from "zod";

// Anti-spam checks for the public contact form. Every check here runs before
// any email is sent, so a rejected submission never touches the Gmail quota.

// ─────────────────────────────────────────────
// Cloudflare Turnstile
// ─────────────────────────────────────────────

const SITEVERIFY_URL = "https://challenges.cloudflare.com/turnstile/v0/siteverify";

export type TurnstileResult =
  | { ok: true }
  | { ok: false; reason: "missing" | "invalid" | "unavailable"; codes?: string[] };

// Fails closed: no secret configured, Cloudflare unreachable or any answer
// other than success means the submission is refused. Cloudflare itself
// rejects expired and already-used tokens ("timeout-or-duplicate").
export async function verifyTurnstile(token: unknown, remoteIp?: string): Promise<TurnstileResult> {
  if (typeof token !== "string" || !token.trim() || token.length > 2048) {
    return { ok: false, reason: "missing" };
  }

  const secret = process.env.TURNSTILE_SECRET_KEY;
  if (!secret) {
    console.error("[contact] TURNSTILE_SECRET_KEY is not set — refusing contact submissions");
    return { ok: false, reason: "unavailable" };
  }

  const body = new URLSearchParams({ secret, response: token });
  if (remoteIp) body.set("remoteip", remoteIp);

  let data: any;
  try {
    const res = await fetch(SITEVERIFY_URL, {
      method: "POST",
      body,
      signal: AbortSignal.timeout(8000),
    });
    data = await res.json();
  } catch (err) {
    console.error("[contact] Turnstile verification request failed:", err);
    return { ok: false, reason: "unavailable" };
  }

  if (data?.success !== true) {
    const codes: string[] = Array.isArray(data?.["error-codes"]) ? data["error-codes"] : [];
    // Our own misconfiguration (bad secret) is not the visitor's fault.
    if (codes.some((c) => c === "missing-input-secret" || c === "invalid-input-secret")) {
      console.error("[contact] Turnstile secret rejected by Cloudflare:", codes);
      return { ok: false, reason: "unavailable", codes };
    }
    return { ok: false, reason: "invalid", codes };
  }

  // A token issued for another widget/action on the site is not accepted here.
  if (data.action && data.action !== "contact") {
    return { ok: false, reason: "invalid", codes: ["action-mismatch"] };
  }

  // Optional: TURNSTILE_ALLOWED_HOSTNAMES=www.oriyoninternational.com,oriyoninternational.com
  const allowed = (process.env.TURNSTILE_ALLOWED_HOSTNAMES || "")
    .split(",")
    .map((h) => h.trim().toLowerCase())
    .filter(Boolean);
  if (allowed.length && !allowed.includes(String(data.hostname || "").toLowerCase())) {
    return { ok: false, reason: "invalid", codes: ["hostname-mismatch"] };
  }

  return { ok: true };
}

// ─────────────────────────────────────────────
// Input validation
// ─────────────────────────────────────────────

const collapseSpaces = (s: string) => s.replace(/\s+/g, " ").trim();
// Control characters other than tab/newline never belong in a form field.
const CONTROL_CHARS = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/;

// Letters in any language, plus spaces, apostrophes, hyphens and full stops.
const NAME_PATTERN = /^[\p{L}\p{M}][\p{L}\p{M}'’.\- ]*$/u;

const nameField = (label: string) =>
  z
    .string({ required_error: `${label} is required` })
    .transform(collapseSpaces)
    .pipe(
      z
        .string()
        .min(1, `${label} is required`)
        .max(60, `${label} is too long`)
        .regex(NAME_PATTERN, `${label} can only contain letters, spaces, apostrophes and hyphens`),
    );

const URL_PATTERN = /(https?:\/\/|www\.)/gi;

export const contactSchema = z
  .object({
    firstName: nameField("First name"),
    lastName: nameField("Last name"),
    email: z
      .string({ required_error: "Email is required" })
      .trim()
      .toLowerCase()
      .max(254, "Email is too long")
      .email("Please enter a valid email address"),
    phone: z
      .string({ required_error: "Phone number is required" })
      .trim()
      // Spaces, dashes, dots and brackets are formatting, not part of the number.
      .transform((p) => p.replace(/[\s\-().]/g, ""))
      .pipe(z.string().regex(/^\+?\d{7,15}$/, "Please enter a valid phone number (7–15 digits)")),
    message: z
      .string({ required_error: "Message is required" })
      .transform((m) => m.replace(/\r\n?/g, "\n").replace(/\n{3,}/g, "\n\n").trim())
      .pipe(
        z
          .string()
          .min(10, "Message must be at least 10 characters")
          .max(2000, "Message is too long (2,000 characters maximum)"),
      ),
  })
  .superRefine((d, ctx) => {
    for (const key of ["firstName", "lastName", "email", "phone", "message"] as const) {
      if (CONTROL_CHARS.test(d[key])) {
        ctx.addIssue({ code: z.ZodIssueCode.custom, path: [key], message: "Contains invalid characters" });
      }
    }

    const words = d.message.split(/\s+/).filter((w) => /\p{L}/u.test(w));
    if (words.length < 2) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["message"], message: "Please write a few words about your enquiry" });
    }

    if ((d.message.match(URL_PATTERN) || []).length > 2) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["message"], message: "Please include no more than 2 links" });
    }

    const lowerMessage = d.message.toLowerCase();
    if (
      lowerMessage === d.email ||
      lowerMessage === `${d.firstName} ${d.lastName}`.toLowerCase() ||
      lowerMessage === d.firstName.toLowerCase()
    ) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["message"], message: "Please write a few words about your enquiry" });
    }
  });

export type ContactInput = z.infer<typeof contactSchema>;

// First error per field, as plain strings the form can show directly.
export function contactFieldErrors(error: z.ZodError): Record<string, string> {
  const out: Record<string, string> = {};
  for (const issue of error.issues) {
    const key = String(issue.path[0] ?? "form");
    if (!out[key]) out[key] = issue.message;
  }
  return out;
}

// ─────────────────────────────────────────────
// Duplicate detection
// ─────────────────────────────────────────────

const DUPLICATE_WINDOW_MS = 24 * 60 * 60 * 1000;
const MAX_TRACKED = 5000;
const recentSubmissions = new Map<string, number>();

function submissionKey(d: ContactInput): string {
  const normalisedMessage = d.message.toLowerCase().replace(/\s+/g, " ");
  return createHash("sha256").update(`${d.email}\n${normalisedMessage}`).digest("hex");
}

// True if the same email + message was accepted in the last 24 hours.
// Kept in memory: a restart forgets it, which only means one extra email.
export function isDuplicateSubmission(d: ContactInput, now = Date.now()): boolean {
  const seenAt = recentSubmissions.get(submissionKey(d));
  return seenAt !== undefined && now - seenAt < DUPLICATE_WINDOW_MS;
}

export function rememberSubmission(d: ContactInput, now = Date.now()): void {
  for (const [key, at] of recentSubmissions) {
    if (now - at >= DUPLICATE_WINDOW_MS) recentSubmissions.delete(key);
  }
  if (recentSubmissions.size >= MAX_TRACKED) {
    const oldest = recentSubmissions.keys().next().value;
    if (oldest !== undefined) recentSubmissions.delete(oldest);
  }
  recentSubmissions.set(submissionKey(d), now);
}

// Undo rememberSubmission when sending failed, so the person can retry.
export function forgetSubmission(d: ContactInput): void {
  recentSubmissions.delete(submissionKey(d));
}

// ─────────────────────────────────────────────
// Service-wide cap
// ─────────────────────────────────────────────

// Per-IP limits live in the gateway. This cap protects the Gmail daily quota
// even if a bot rotates IP addresses or calls this service directly: at most
// CONTACT_MAX_PER_HOUR accepted messages per hour across everyone (default 20,
// i.e. up to 40 emails/hour including the auto-replies).
const HOUR_MS = 60 * 60 * 1000;
const acceptedTimestamps: number[] = [];

export function contactHourlyCapReached(now = Date.now()): boolean {
  const max = Math.max(1, Number(process.env.CONTACT_MAX_PER_HOUR) || 20);
  while (acceptedTimestamps.length && now - acceptedTimestamps[0] >= HOUR_MS) acceptedTimestamps.shift();
  return acceptedTimestamps.length >= max;
}

export function recordAcceptedContact(now = Date.now()): void {
  acceptedTimestamps.push(now);
}
