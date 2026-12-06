import { Router, Request, Response } from "express";
import { eq } from "drizzle-orm";
import { z } from "zod";
import { db } from "../index";
import { subscribers } from "../db/schema";
import { sendEmail, templates } from "../email";
import {
  contactSchema,
  contactFieldErrors,
  verifyTurnstile,
  isDuplicateSubmission,
  rememberSubmission,
  forgetSubmission,
  contactHourlyCapReached,
  recordAcceptedContact,
} from "./contactProtection";
import { checkEmailAddress } from "../utils/emailCheck";

export const contactRouter = Router();
export const newsletterRouter = Router();

// Contact form text is user input: escape it before putting it in an HTML email.
function escapeHtml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

// ─────────────────────────────────────────────
// CONTACT
// ─────────────────────────────────────────────

// The same reply a real submission gets, so bots can't tell they were dropped.
const CONTACT_SUCCESS = { message: "Message sent successfully" };

// POST /contact
// Checks run in this order and every one happens before any email is sent:
// honeypot → field validation → email domain → Turnstile → duplicate → hourly cap.
// (The email check runs before Turnstile so a typo does not use up the token.)
contactRouter.post("/", async (req: Request, res: Response) => {
  const body = (req.body && typeof req.body === "object" ? req.body : {}) as Record<string, unknown>;

  // Honeypot: a hidden field people never see or fill in.
  if (typeof body.website === "string" && body.website.trim() !== "") {
    console.warn("[contact] Dropped submission: honeypot filled");
    return res.json(CONTACT_SUCCESS);
  }

  const parsed = contactSchema.safeParse(body);
  if (!parsed.success) {
    const fieldErrors = contactFieldErrors(parsed.error);
    return res.status(400).json({ error: Object.values(fieldErrors)[0] || "Invalid submission", fieldErrors });
  }

  const emailCheck = await checkEmailAddress(parsed.data.email);
  if (!emailCheck.ok) {
    return res.status(400).json({ error: emailCheck.message, fieldErrors: { email: emailCheck.message }, code: emailCheck.code });
  }

  const turnstile = await verifyTurnstile(body.turnstileToken);
  if (!turnstile.ok) {
    if (turnstile.reason === "unavailable") {
      return res.status(503).json({ error: "We could not verify your submission right now. Please try again in a few minutes." });
    }
    console.warn(`[contact] Rejected submission: Turnstile ${turnstile.reason}${turnstile.codes?.length ? ` (${turnstile.codes.join(",")})` : ""}`);
    return res.status(400).json({ error: "Security check failed. Please complete the verification and try again.", code: "turnstile" });
  }

  const submission = parsed.data;

  if (isDuplicateSubmission(submission)) {
    console.warn("[contact] Dropped submission: duplicate of a message accepted in the last 24 hours");
    return res.json(CONTACT_SUCCESS);
  }

  if (contactHourlyCapReached()) {
    console.warn("[contact] Rejected submission: hourly contact cap reached");
    return res.status(429).json({ error: "We are receiving a lot of messages right now. Please try again later or email info@oriyoninternational.com." });
  }

  // Claim it before sending so a double-click can't send the same message twice.
  rememberSubmission(submission);
  recordAcceptedContact();

  const { firstName, lastName, email, phone, message } = submission;

  try {
    // Send confirmation to the sender
    // Escaped: this email goes to whatever address was typed into the form
    const tpl = templates.contactReceived(escapeHtml(firstName));
    await sendEmail({ to: email, ...tpl });

    // Forward the message to Oriyon's inbox
    await sendEmail({
      to: process.env.CONTACT_NOTIFY_TO || process.env.EMAIL_FROM!,
      subject: `New contact message from ${firstName} ${lastName}`.replace(/[\r\n]+/g, " ").slice(0, 200),
      html: `
        <p><strong>Name:</strong> ${escapeHtml(firstName)} ${escapeHtml(lastName)}</p>
        <p><strong>Email:</strong> ${escapeHtml(email)}</p>
        <p><strong>Phone:</strong> ${escapeHtml(phone)}</p>
        <p><strong>Message:</strong></p>
        <p style="white-space: pre-wrap;">${escapeHtml(message)}</p>
      `,
    });

    return res.json(CONTACT_SUCCESS);
  } catch {
    forgetSubmission(submission);
    return res.status(500).json({ error: "Failed to send message" });
  }
});

// ─────────────────────────────────────────────
// NEWSLETTER
// ─────────────────────────────────────────────

// POST /newsletter/subscribe
newsletterRouter.post("/subscribe", async (req: Request, res: Response) => {
  const schema = z.object({
    email: z.string().email(),
    firstName: z.string().optional(),
    lastName: z.string().optional(),
  });

  const parsed = schema.safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ error: parsed.error.flatten() });

  const emailCheck = await checkEmailAddress(parsed.data.email);
  if (!emailCheck.ok) return res.status(400).json({ error: emailCheck.message, field: "email", code: emailCheck.code });

  try {
    await db
      .insert(subscribers)
      .values({ ...parsed.data, isActive: true })
      .onConflictDoNothing();

    return res.json({ message: "Subscribed successfully" });
  } catch {
    return res.status(500).json({ error: "Failed to subscribe" });
  }
});

// DELETE /newsletter/unsubscribe
newsletterRouter.delete("/unsubscribe", async (req: Request, res: Response) => {
  const { email } = req.body;
  if (!email) return res.status(400).json({ error: "email required" });

  try {
    await db
      .update(subscribers)
      .set({ isActive: false, unsubscribedAt: new Date() })
      .where(eq(subscribers.email, email));
    return res.json({ message: "Unsubscribed successfully" });
  } catch {
    return res.status(500).json({ error: "Failed to unsubscribe" });
  }
});
