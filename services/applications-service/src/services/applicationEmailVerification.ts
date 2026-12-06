// ─────────────────────────────────────────────
// Email verification for EEWYLA applications (layer 4)
//
//   POST /applications/email-challenges         → emails a 6-digit code
//   POST /applications/email-challenges/verify  → returns a signed token
//   POST /applications                          → requires that token when
//                                                 REQUIRE_APPLICATION_EMAIL_VERIFICATION=true
//
// Codes are stored in the existing workshop_email_challenges table under
// the name "eewyla-application", so no database change is needed. The code
// email is sent directly (not through RabbitMQ) so the applicant is told at
// once if it could not be sent.
// ─────────────────────────────────────────────
import crypto from "crypto";
import jwt from "jsonwebtoken";
import { and, desc, eq, gt, sql } from "drizzle-orm";
import { db } from "../index";
import { workshopEmailChallenges } from "../db/schema";
import { requireEnv } from "../utils/env";
import { baseLayout, sendEmailDirect } from "./eventEmails";

const JWT_SECRET = requireEnv("JWT_SECRET");

export const APPLICATION_CHALLENGE_SLUG = "eewyla-application";
const CODE_TTL_MINUTES = 10;
const MAX_CODES_PER_WINDOW = 5; // per email, per CODE_TTL_MINUTES
const MAX_ATTEMPTS = 5;
const TOKEN_TTL = "24h"; // long enough to finish the rest of the form calmly
const TOKEN_PURPOSE = "application_email_verified";

type Failure = { ok: false; status: number; error: string; code?: string };

export function isApplicationEmailVerificationRequired(): boolean {
  return (process.env.REQUIRE_APPLICATION_EMAIL_VERIFICATION || "").toLowerCase() === "true";
}

function hashCode(code: string): string {
  return crypto.createHash("sha256").update(code).digest("hex");
}

function codeEmail(code: string): { subject: string; html: string } {
  return {
    subject: "Your EEWYLA application verification code",
    html: baseLayout(`
      <h2 style="margin-top:0; color:#1E3F20;">Confirm your email address</h2>
      <p>Hello,</p>
      <p>Use this code to confirm your email address on your <strong>EEWYLA training application</strong>:</p>
      <div class="code-box">
        <div class="code">${code}</div>
      </div>
      <p>The code expires in ${CODE_TTL_MINUTES} minutes. If you did not start an EEWYLA application, you can ignore this email.</p>
    `),
  };
}

// `email` must already be normalised (trimmed, lower case) and checked.
export async function issueApplicationEmailCode(email: string, ipAddress: string): Promise<{ ok: true } | Failure> {
  const windowStart = new Date(Date.now() - CODE_TTL_MINUTES * 60 * 1000);
  const [recent] = await db
    .select({ count: sql<number>`count(*)::int` })
    .from(workshopEmailChallenges)
    .where(
      and(
        eq(workshopEmailChallenges.email, email),
        eq(workshopEmailChallenges.workshopSlug, APPLICATION_CHALLENGE_SLUG),
        gt(workshopEmailChallenges.createdAt, windowStart)
      )
    );
  if (recent && recent.count >= MAX_CODES_PER_WINDOW) {
    return {
      ok: false,
      status: 429,
      error: `Too many codes requested. Please wait ${CODE_TTL_MINUTES} minutes and try again.`,
    };
  }

  const code = crypto.randomInt(100000, 1000000).toString();
  const [challenge] = await db
    .insert(workshopEmailChallenges)
    .values({
      email,
      workshopSlug: APPLICATION_CHALLENGE_SLUG,
      codeHash: hashCode(code),
      expiresAt: new Date(Date.now() + CODE_TTL_MINUTES * 60 * 1000),
      attempts: 0,
      maxAttempts: MAX_ATTEMPTS,
      used: false,
      ipAddress: ipAddress.slice(0, 100),
    })
    .returning({ id: workshopEmailChallenges.id });

  const { subject, html } = codeEmail(code);
  const sent = await sendEmailDirect(email, subject, html);
  if (!sent) {
    // Retire the unusable code so it does not count as pending.
    await db
      .update(workshopEmailChallenges)
      .set({ used: true, usedAt: new Date() })
      .where(eq(workshopEmailChallenges.id, challenge.id));
    return {
      ok: false,
      status: 502,
      error: "We couldn't send the code right now. Please check the address and try again in a few minutes.",
      code: "EMAIL_SEND_FAILED",
    };
  }

  if (process.env.NODE_ENV !== "production") {
    console.log(`[DEV OTP LOG] Application verification code for ${email}: ${code}`);
  }
  return { ok: true };
}

export async function verifyApplicationEmailCode(
  email: string,
  code: string
): Promise<{ ok: true; token: string } | Failure> {
  const [challenge] = await db
    .select()
    .from(workshopEmailChallenges)
    .where(
      and(
        eq(workshopEmailChallenges.email, email),
        eq(workshopEmailChallenges.workshopSlug, APPLICATION_CHALLENGE_SLUG),
        eq(workshopEmailChallenges.used, false)
      )
    )
    .orderBy(desc(workshopEmailChallenges.createdAt))
    .limit(1);

  if (!challenge || challenge.expiresAt.getTime() < Date.now()) {
    return { ok: false, status: 400, error: "This code has expired or was not found. Please request a new code.", code: "CODE_EXPIRED" };
  }
  if (challenge.attempts >= challenge.maxAttempts) {
    return { ok: false, status: 429, error: "Too many incorrect attempts. Please request a new code.", code: "CODE_LOCKED" };
  }

  const expected = Buffer.from(challenge.codeHash, "hex");
  const given = Buffer.from(hashCode(code), "hex");
  if (expected.length !== given.length || !crypto.timingSafeEqual(expected, given)) {
    const attempts = challenge.attempts + 1;
    await db.update(workshopEmailChallenges).set({ attempts }).where(eq(workshopEmailChallenges.id, challenge.id));
    const remaining = challenge.maxAttempts - attempts;
    return {
      ok: false,
      status: 400,
      error: remaining > 0 ? `That code is not correct. ${remaining} attempt(s) left.` : "Too many incorrect attempts. Please request a new code.",
      code: remaining > 0 ? "CODE_INCORRECT" : "CODE_LOCKED",
    };
  }

  await db
    .update(workshopEmailChallenges)
    .set({ used: true, usedAt: new Date() })
    .where(eq(workshopEmailChallenges.id, challenge.id));

  const token = jwt.sign({ sub: email, purpose: TOKEN_PURPOSE }, JWT_SECRET, { expiresIn: TOKEN_TTL });
  return { ok: true, token };
}

// True when `token` was issued by verifyApplicationEmailCode for `email`.
export function isValidApplicationEmailToken(token: string | null | undefined, email: string): boolean {
  if (!token) return false;
  try {
    const decoded = jwt.verify(token, JWT_SECRET) as { sub?: string; purpose?: string };
    return decoded.purpose === TOKEN_PURPOSE && decoded.sub === email.trim().toLowerCase();
  } catch {
    return false;
  }
}
