import { Resend } from "resend";
import nodemailer, { Transporter } from "nodemailer";

const FROM = process.env.EMAIL_FROM || "no-reply@oriyoninternational.com";
const REPLY_TO = process.env.EMAIL_REPLY_TO || undefined;
const DEFAULT_BASE_URL = (process.env.FRONTEND_URL || "https://oriyon.themydee.com").replace(/\/$/, "");

// EMAIL_PROVIDER=smtp sends through an SMTP account (e.g. Gmail with an App
// Password: SMTP_HOST, SMTP_PORT, SMTP_USER, SMTP_PASS). Anything else uses
// Resend (RESEND_API_KEY). Switching back is a one-line .env change.
const USE_SMTP = (process.env.EMAIL_PROVIDER || "").toLowerCase() === "smtp";
const PROVIDER_LABEL = USE_SMTP ? "SMTP" : "Resend API";

let resendClient: Resend | null = null;
let smtpTransport: Transporter | null = null;

function getResend(): Resend {
  if (!resendClient) resendClient = new Resend(process.env.RESEND_API_KEY!);
  return resendClient;
}

function getSmtp(): Transporter {
  if (!smtpTransport) {
    const port = Number(process.env.SMTP_PORT || 465);
    smtpTransport = nodemailer.createTransport({
      host: process.env.SMTP_HOST || "smtp.gmail.com",
      port,
      secure: port === 465,
      auth: { user: process.env.SMTP_USER, pass: process.env.SMTP_PASS },
    });
  }
  return smtpTransport;
}

console.log(`[notifications] Email provider: ${USE_SMTP ? `SMTP (${process.env.SMTP_HOST || "smtp.gmail.com"})` : "Resend"}`);

interface SendEmailOptions {
  to: string;
  subject: string;
  html: string;
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

// Returns Resend's { data, error } shape for both providers so the retry
// logic below stays the same.
async function deliver(
  to: string,
  subject: string,
  html: string,
): Promise<{ data?: unknown; error?: { name: string; message: string } | null }> {
  if (!USE_SMTP) {
    return getResend().emails.send({ from: FROM, to, subject, html, ...(REPLY_TO ? { reply_to: REPLY_TO } : {}) });
  }
  try {
    const info = await getSmtp().sendMail({ from: FROM, to, subject, html, ...(REPLY_TO ? { replyTo: REPLY_TO } : {}) });
    return { data: { id: info.messageId }, error: null };
  } catch (err: any) {
    return { error: { name: "smtp_error", message: String(err?.response || err?.message || err) } };
  }
}

export async function sendEmail(
  { to, subject, html }: SendEmailOptions,
  attempt = 1
): Promise<any> {
  const MAX_ATTEMPTS = 4;

  try {
    const result = await deliver(to, subject, html);

    if (result.error) {
      // Retry on rate limit specifically
      if (result.error.name === "rate_limit_exceeded" && attempt < MAX_ATTEMPTS) {
        const backoffMs = 1000 * 2 ** (attempt - 1); // 1s, 2s, 4s
        console.warn(
          `[notifications] Rate limited sending to ${to}. Retrying in ${backoffMs}ms (attempt ${attempt}/${MAX_ATTEMPTS})`
        );
        await sleep(backoffMs);
        return sendEmail({ to, subject, html }, attempt + 1);
      }

      console.error(`[notifications] ${PROVIDER_LABEL} error for ${to}:`, result.error);
      throw new Error(`${PROVIDER_LABEL} Error: ${result.error.message}`);
    }

    console.log(`[notifications] Email sent to ${to} — subject: "${subject}"`);
    return result;
  } catch (err) {
    if (attempt < MAX_ATTEMPTS) {
      const backoffMs = 1000 * 2 ** (attempt - 1);
      console.warn(
        `[notifications] Send failed for ${to}, retrying in ${backoffMs}ms (attempt ${attempt}/${MAX_ATTEMPTS})`
      );
      await sleep(backoffMs);
      return sendEmail({ to, subject, html }, attempt + 1);
    }
    console.error(`[notifications] Failed to send email to ${to} after ${MAX_ATTEMPTS} attempts:`, err);
    throw err;
  }
}

// ─────────────────────────────────────────────
// BASE LAYOUT
// Wraps every email in a consistent shell.
// LOGO: replace LOGO_URL with your hosted CDN
// image URL when ready for production.
// ─────────────────────────────────────────────

const LOGO_URL = "https://res.cloudinary.com/dpbba8033/image/upload/v1775955555/logo_tre5jx.svg";

function escapeHtml(value: string) {
  return String(value ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function base(content: string, preheader = "", baseUrl?: string) {
  const effectiveBaseUrl = (baseUrl || DEFAULT_BASE_URL).replace(/\/$/, "");
  return `
<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <meta http-equiv="X-UA-Compatible" content="IE=edge" />
  <title>Oriyon International</title>
  <!--[if mso]>
  <noscript>
    <xml><o:OfficeDocumentSettings><o:PixelsPerInch>96</o:PixelsPerInch></o:OfficeDocumentSettings></xml>
  </noscript>
  <![endif]-->
  <style>
    * { margin: 0; padding: 0; box-sizing: border-box; }
    body { background-color: #f4f4f0; font-family: Georgia, 'Times New Roman', serif; -webkit-font-smoothing: antialiased; }
    .preheader { display: none; max-height: 0; overflow: hidden; mso-hide: all; }
    a { color: inherit; }
    @media only screen and (max-width: 600px) {
      .email-card { border-radius: 0 !important; border-left: none !important; border-right: none !important; }
      .email-body { padding: 28px 24px !important; }
      .email-header { padding: 20px 24px !important; }
      .email-footer { padding: 20px 24px 28px !important; }
    }
  </style>
</head>
<body style="background-color:#f4f4f0; margin:0; padding:0;">

  ${preheader ? `<div class="preheader" style="display:none;max-height:0;overflow:hidden;mso-hide:all;">${preheader}&nbsp;&zwnj;&nbsp;&zwnj;&nbsp;&zwnj;&nbsp;&zwnj;&nbsp;&zwnj;</div>` : ""}

  <table width="100%" cellpadding="0" cellspacing="0" border="0" style="background-color:#f4f4f0; padding:40px 16px;">
    <tr>
      <td align="center">
        <table class="email-card" width="100%" cellpadding="0" cellspacing="0" border="0"
          style="max-width:580px; background-color:#ffffff; border-radius:8px; overflow:hidden; border:1px solid #e2e0d8;">

          <!-- Header -->
          <tr>
            <td class="email-header" style="background-color:#0d1f0f; padding:28px 40px;">
              <table width="100%" cellpadding="0" cellspacing="0" border="0">
                <tr>
                  <td>
                    <img src="${LOGO_URL}" alt="Oriyon International" height="30"
                      style="display:block; height:30px; max-width:160px;" />
                  </td>
                  <td align="right">
                    <p style="color:#7a9e7e; font-size:10px; letter-spacing:2px; text-transform:uppercase; font-family:Arial,sans-serif; margin:0;">
                      EEWYLA Programme
                    </p>
                  </td>
                </tr>
              </table>
            </td>
          </tr>

          <!-- Body -->
          <tr>
            <td class="email-body" style="padding:40px 40px 32px;">
              ${content}
            </td>
          </tr>

          <!-- Divider -->
          <tr>
            <td style="padding:0 40px;">
              <hr style="border:none; border-top:1px solid #e2e0d8;" />
            </td>
          </tr>

          <!-- Footer -->
          <tr>
            <td class="email-footer" style="padding:24px 40px 32px;">
              <p style="font-family:Arial,sans-serif; font-size:11px; color:#9e9c94; line-height:1.8; margin:0;">
                Oriyon International &middot; EEWYLA Training Programme<br/>
                Oyo State, Nigeria &middot;
                <a href="mailto:eewyla@oriyoninternational.com" style="color:#9e9c94; text-decoration:underline;">eewyla@oriyoninternational.com</a>
                <br/><br/>
                You are receiving this email because you are registered with the EEWYLA Training Programme.<br/>
                <a href="${effectiveBaseUrl}" style="color:#5a7a5e; text-decoration:none;">${effectiveBaseUrl.replace(/^https?:\/\//, "")}</a>
              </p>
            </td>
          </tr>

        </table>
      </td>
    </tr>
  </table>

</body>
</html>`.trim();
}

// ─────────────────────────────────────────────
// COMPONENT HELPERS
// ─────────────────────────────────────────────

function heading(text: string) {
  return `
    <h1 style="font-family:Georgia,'Times New Roman',serif; font-size:26px; font-weight:normal; color:#0d1f0f; line-height:1.35; margin:0 0 20px;">
      ${text}
    </h1>`;
}

function para(text: string) {
  return `
    <p style="font-family:Arial,sans-serif; font-size:15px; color:#3d3d3a; line-height:1.75; margin:0 0 16px;">
      ${text}
    </p>`;
}

function ctaButton(label: string, href: string) {
  return `
    <table cellpadding="0" cellspacing="0" border="0" style="margin:28px 0;">
      <tr>
        <td style="background-color:#0d1f0f; border-radius:4px;">
          <a href="${href}" target="_blank"
            style="display:inline-block; padding:14px 28px; font-family:Arial,sans-serif; font-size:14px; font-weight:bold; letter-spacing:0.5px; color:#ffffff; text-decoration:none;">
            ${label} &rarr;
          </a>
        </td>
      </tr>
    </table>`;
}

function infoBox(rows: { label: string; value: string }[]) {
  const rowsHtml = rows.map(({ label, value }) => `
    <tr>
      <td style="font-family:Arial,sans-serif; font-size:13px; color:#9e9c94; padding:7px 16px 7px 0; white-space:nowrap; vertical-align:top;">
        ${label}
      </td>
      <td style="font-family:Arial,sans-serif; font-size:13px; color:#0d1f0f; padding:7px 0; font-weight:bold; vertical-align:top;">
        ${value}
      </td>
    </tr>`).join("");
  return `
    <table cellpadding="0" cellspacing="0" border="0"
      style="background-color:#f8f7f2; border:1px solid #e2e0d8; border-radius:4px; padding:4px 20px; margin:20px 0; width:100%;">
      <tr><td><table cellpadding="0" cellspacing="0" border="0" width="100%">${rowsHtml}</table></td></tr>
    </table>`;
}

function notice(text: string, type: "info" | "warning" = "info") {
  const border = type === "warning" ? "#c9a84c" : "#5a7a5e";
  const bg = type === "warning" ? "#fdf8ee" : "#f2f7f2";
  return `
    <table cellpadding="0" cellspacing="0" border="0"
      style="border-left:3px solid ${border}; background-color:${bg}; margin:20px 0; width:100%;">
      <tr>
        <td style="padding:12px 16px; font-family:Arial,sans-serif; font-size:13px; color:#3d3d3a; line-height:1.65;">
          ${text}
        </td>
      </tr>
    </table>`;
}

function signature() {
  return `
    <p style="font-family:Georgia,'Times New Roman',serif; font-size:15px; color:#0d1f0f; margin:28px 0 0; font-style:italic;">
      The Oriyon Team
    </p>`;
}

// ─────────────────────────────────────────────
// EMAIL TEMPLATES
// ─────────────────────────────────────────────

export const templates = {

  // ── Applications ──────────────────────────────────────────────

  customDirectEmail: (firstName: string, subject: string, bodyText: string) => ({
    subject,
    html: base(`
      ${heading(`Hi ${firstName},`)}
      ${bodyText.split('\n').filter(line => line.trim() !== '').map(p => para(p)).join('')}
      ${signature()}
    `, subject),
  }),

  applicationConfirmation: (firstName: string) => ({
    subject: "We received your EEWYLA application",
    html: base(`
      ${heading(`Hi ${firstName},`)}
      ${para("Thank you for applying to the <strong>EEWYLA Training Programme</strong> by Oriyon International.")}
      ${para("Your application has been received and is now under review. Our team carefully assesses every submission and we will get back to you within <strong>5–7 working days</strong>.")}
      ${notice(`Questions in the meantime? Reach us at <a href="mailto:eewyla@oriyoninternational.com" style="color:#5a7a5e;">eewyla@oriyoninternational.com</a>.`)}
      ${signature()}
    `, "Your EEWYLA application has been received — we'll be in touch within 5–7 working days."),
  }),

  applicationApproved: (firstName: string, approvedRole?: string) => ({
    subject: "Congratulations — your EEWYLA application has been approved",
    html: base(`
      ${heading(`Congratulations, ${firstName}.`)}
      ${para("Your application to the <strong>EEWYLA Training Programme</strong> has been approved. You are now part of the Oriyon International family.")}
      ${approvedRole ? para(`You have been approved for the track: <strong>${approvedRole}</strong>.`) : ""}
      ${para("You will receive a separate email shortly with a link to set up your account password and access the training portal. Please check your inbox — and your spam folder, just in case.")}
      ${notice("If you do not receive your account setup email within 15 minutes, contact us at <a href=\"mailto:eewyla@oriyoninternational.com\" style=\"color:#5a7a5e;\">eewyla@oriyoninternational.com</a> and we will resend it.")}
      ${para("We look forward to supporting your growth through the programme.")}
      ${signature()}
    `, `You've been accepted into the EEWYLA Training Programme${approvedRole ? ` for ${approvedRole}` : ""} — your account setup link is on its way.`),
  }),

  applicationRejected: (firstName: string) => ({
    subject: "Update on your EEWYLA application",
    html: base(`
      ${heading(`Hi ${firstName},`)}
      ${para("Thank you for your interest in the EEWYLA Training Programme and for taking the time to apply.")}
      ${para("After a thorough review of all applications, we are unable to offer you a place in the current cohort. This was a competitive intake and we appreciate the effort you put into your application.")}
      ${para("We encourage you to apply again when the next cohort opens. We announce future intakes on our website and through our mailing list.")}
      ${notice(`For feedback on your application or to register interest in future cohorts, contact us at <a href="mailto:eewyla@oriyoninternational.com" style="color:#5a7a5e;">eewyla@oriyoninternational.com</a>.`)}
      ${signature()}
    `, "An update on your EEWYLA Training Programme application."),
  }),

  applicationShortlisted: (firstName: string) => ({
    subject: "Great news — you've been shortlisted for EEWYLA",
    html: base(`
    ${heading(`Hi ${firstName}, you've been shortlisted.`)}
    ${para("We are pleased to inform you that your application to the <strong>EEWYLA Training Programme</strong> has been reviewed and you have been <strong>shortlisted</strong> for the next stage.")}
    ${para("Our team will be in touch shortly with the next steps. Please ensure your contact details are up to date and watch your inbox carefully.")}
    ${notice(`Questions? Contact us at <a href="mailto:eewyla@oriyoninternational.com" style="color:#5a7a5e;">eewyla@oriyoninternational.com</a>.`)}
    ${signature()}
  `, "You've been shortlisted for the EEWYLA Training Programme — next steps coming soon."),
  }),

  applicationRejectionReview: (firstName: string) => ({
    subject: "Update on your EEWYLA application",
    html: base(`
    ${heading(`Hi ${firstName},`)}
    ${para("Thank you for your patience while we review applications for the EEWYLA Training Programme.")}
    ${para("Your application has been flagged for <strong>further review</strong> by our team. This is a normal part of our assessment process and does not mean your application has been rejected.")}
    ${para("We will contact you with a final decision within <strong>3–5 working days</strong>. No action is required from you at this time.")}
    ${notice(`If you have any questions or updates to share about your application, reach us at <a href="mailto:eewyla@oriyoninternational.com" style="color:#5a7a5e;">eewyla@oriyoninternational.com</a>.`)}
    ${signature()}
  `, "Your EEWYLA application is under further review — we'll be in touch within 3–5 working days."),
  }),

  applicationRescued: (firstName: string) => ({
    subject: "Great news — your EEWYLA application has been reconsidered",
    html: base(`
    ${heading(`Hi ${firstName}, we have good news.`)}
    ${para("After further review, we are pleased to let you know that your application to the <strong>EEWYLA Training Programme</strong> has been reconsidered and you have been <strong>shortlisted</strong>.")}
    ${para("Our team will be in touch shortly with details on the next steps. Thank you for your patience during the review process.")}
    ${notice(`Questions? Contact us at <a href="mailto:eewyla@oriyoninternational.com" style="color:#5a7a5e;">eewyla@oriyoninternational.com</a>.`)}
    ${signature()}
  `, "Your EEWYLA application has been reconsidered — you've been shortlisted."),
  }),

  // ── Account Setup ──────────────────────────────────────────────

  // ── Account Setup ──────────────────────────────────────────────

  accountSetup: (firstName: string, setupLink: string, baseUrl?: string) => ({
    subject: "Set up your Oriyon International account",
    html: base(`
      ${heading(`Hi ${firstName}, your account is ready.`)}
      ${para("An account has been created for you on the Oriyon International platform. Click the button below to set your password and activate your access.")}
      ${ctaButton("Set Up My Account", setupLink)}
      ${notice("<strong>This link expires in 24 hours.</strong> If it expires before you use it, contact us at <a href=\"mailto:eewyla@oriyoninternational.com\" style=\"color:#5a7a5e;\">eewyla@oriyoninternational.com</a> and we will send a new one.", "warning")}
      ${para("Once active, your account gives you access to the EEWYLA training portal, your cohort schedule, and all programme resources.")}
      ${para("If you were not expecting this email, please ignore it — no action is required and your account will not be activated without the link.")}
      ${signature()}
    `, "Your Oriyon International account is ready — click to set your password and get started.", baseUrl),
  }),

  // ── Password Reset ─────────────────────────────────────────────

  passwordReset: (firstName: string, resetLink: string, baseUrl?: string) => ({
    subject: "Reset your Oriyon International password",
    html: base(`
      ${heading(`Hi ${firstName},`)}
      ${para("We received a request to reset the password on your Oriyon International account. Click the button below to create a new password.")}
      ${ctaButton("Reset My Password", resetLink)}
      ${notice("<strong>This link expires in 1 hour.</strong> If it expires, you can request a new reset link from the login page.", "warning")}
      ${para("If you did not request a password reset, you can safely ignore this email. Your password will remain unchanged and your account is secure.")}
      ${signature()}
    `, "A password reset was requested for your account — click to set a new password.", baseUrl),
  }),

  // ── LMS ───────────────────────────────────────────────────────

  lessonCompleted: (firstName: string, lessonTitle: string, baseUrl?: string) => {
    const effectiveBaseUrl = (baseUrl || DEFAULT_BASE_URL).replace(/\/$/, "");
    return {
      subject: `Lesson complete — "${lessonTitle}"`,
      html: base(`
        ${heading(`Well done, ${firstName}.`)}
        ${para("You have successfully completed the following lesson:")}
        ${infoBox([{ label: "Lesson completed", value: lessonTitle }])}
        ${para("Every lesson you complete builds your knowledge and brings you closer to full programme certification. Keep up the excellent work.")}
        ${ctaButton("Continue Learning", `${effectiveBaseUrl}/learn/lms/dashboard`)}
        ${signature()}
      `, `You've completed "${lessonTitle}" — keep going!`, baseUrl),
    };
  },

  weekCompleted: (firstName: string, weekTitle: string, baseUrl?: string) => {
    const effectiveBaseUrl = (baseUrl || DEFAULT_BASE_URL).replace(/\/$/, "");
    return {
      subject: `Week complete — "${weekTitle}"`,
      html: base(`
        ${heading(`Outstanding, ${firstName}.`)}
        ${para("You have completed all lessons for the following training week:")}
        ${infoBox([{ label: "Week completed", value: weekTitle }])}
        ${para("Completing a full training week is a significant milestone. You are demonstrating the commitment and discipline that EEWYLA is designed to develop.")}
        ${ctaButton("Continue to Next Week", `${effectiveBaseUrl}/learn/lms/dashboard`)}
        ${signature()}
      `, `You've completed all lessons in "${weekTitle}" — excellent progress.`, baseUrl),
    };
  },

  examSubmitted: (
    firstName: string,
    mcqScore: number,
    hasPending: boolean,
    timedOut: boolean,
    sessionId: string,
    baseUrl?: string
  ) => {
    const effectiveBaseUrl = (baseUrl || DEFAULT_BASE_URL).replace(/\/$/, "");
    return {
      subject: timedOut
        ? "Exam auto-submitted — review your result"
        : "Exam submitted — your score is ready",
      html: base(`
        ${heading(`Hi ${firstName},`)}
        ${para(timedOut
        ? "Your exam was submitted automatically because the allotted time expired."
        : "Your exam has been successfully submitted.")}
        ${infoBox([
          { label: "MCQ score", value: `${mcqScore}%` },
          { label: "Status", value: timedOut ? "Timed out" : "Submitted" },
          { label: "Review status", value: hasPending ? "Pending short/essay marking" : "Fully marked" },
        ])}
        ${hasPending
          ? para("Your multiple choice score is now available. Short answer and essay questions are still being marked by our team, and your final result will be updated once marking is complete.")
          : para("Your exam has been fully marked. The score shown above is your completed result.")}
        ${ctaButton("View exam result", `${effectiveBaseUrl}/learn/lms/exam/session/${sessionId}/result`)}
        ${signature()}
      `, timedOut
        ? "Your exam was auto-submitted because time expired. Your MCQ score is available and the remainder is pending review."
        : "Your exam has been submitted. Your MCQ score is available and final marking is in progress.", baseUrl),
    };
  },

  // ── Contact ───────────────────────────────────────────────────

  contactReceived: (firstName: string, baseUrl?: string) => ({
    subject: "We received your message",
    html: base(`
      ${heading(`Hi ${firstName},`)}
      ${para("Thank you for reaching out to Oriyon International. We have received your message and a member of our team will respond within <strong>2 business days</strong>.")}
      ${notice(`For urgent matters, contact us directly at <a href="mailto:eewyla@oriyoninternational.com" style="color:#5a7a5e;">eewyla@oriyoninternational.com</a>.`)}
      ${signature()}
    `, "We've received your message and will respond within 2 business days.", baseUrl),
  }),

  // ── Cohort & Group Notifications ─────────────────────────────────

  cohortGroupNotification: (
    firstName: string,
    cohortName: string,
    groupName: string,
    location: string = "LAUTECH Ogbomoso",
    timeRange: string = "9:00 AM – 5:00 PM",
    practicalDay?: string,
    baseUrl?: string
  ) => {
    const effectiveBaseUrl = (baseUrl || DEFAULT_BASE_URL).replace(/\/$/, "");
    return {
      subject: `Physical Training Schedule & Group Allocation — ${cohortName || "Cohort 1"}`,
      html: base(`
        ${heading(`Hi ${firstName},`)}
        ${para(`We are pleased to inform you of your official group assignment, physical training location, and daily schedule for <strong>${cohortName || "Cohort 1"}</strong> of the EEWYLA Training Programme.`)}
        ${infoBox([
          { label: "Programme / Cohort", value: cohortName || "Cohort 1" },
          { label: "Assigned Group", value: practicalDay ? `${groupName} (${practicalDay}s)` : groupName },
          { label: "Training Location", value: location },
          { label: "Physical Training Time", value: timeRange },
        ])}
        ${notice(`<strong>Important Notice:</strong> Physical practical sessions run strictly from <strong>${timeRange}</strong> at <strong>${location}</strong>. Please arrive promptly and bring appropriate training attire.`)}
        ${para("You can view your detailed timetable and track your attendance on your LMS portal.")}
        ${ctaButton("Access LMS Dashboard", `${effectiveBaseUrl}/learn/lms/dashboard`)}
        ${signature()}
      `, `Your group allocation: ${groupName} | Location: ${location} | Time: ${timeRange}`, baseUrl),
    };
  },

  // ── Trainer support tickets ───────────────────────────────────
  // Subject lines and messages are written by users, so always escape them.

  ticketCreated: (firstName: string, code: string, subject: string, trainerName: string, baseUrl?: string) => {
    const url = (baseUrl || DEFAULT_BASE_URL).replace(/\/$/, "");
    return {
      subject: `We received your ticket ${code}`,
      html: base(`
        ${heading(`Thank you, ${escapeHtml(firstName)}.`)}
        ${para("Your ticket has been received and our programme team will review it. Everything you share is handled confidentially and is never shown to the trainer concerned.")}
        ${infoBox([
          { label: "Ticket", value: code },
          { label: "Subject", value: escapeHtml(subject) },
          { label: "About", value: escapeHtml(trainerName) },
        ])}
        ${para("We aim to respond within 2 working days. You will get an email whenever we reply or update your ticket.")}
        ${ctaButton("View your ticket", `${url}/learn/lms/support`)}
        ${signature()}
      `, `Ticket ${code} received — we'll be in touch.`, baseUrl),
    };
  },

  ticketReplied: (name: string, code: string, subject: string, message: string, status: string, baseUrl?: string) => {
    const url = (baseUrl || DEFAULT_BASE_URL).replace(/\/$/, "");
    return {
      subject: `New reply on your ticket ${code}`,
      html: base(`
        ${heading(`Hi ${escapeHtml(name)},`)}
        ${para(`The programme team replied to your ticket <strong>${code}</strong> — "${escapeHtml(subject)}".`)}
        ${notice(escapeHtml(message).replace(/\n/g, "<br />"), "info")}
        ${infoBox([{ label: "Status", value: escapeHtml(status) }])}
        ${ctaButton("Reply or view ticket", `${url}/learn/lms/support`)}
        ${signature()}
      `, `New reply on ticket ${code}`, baseUrl),
    };
  },

  ticketStatusChanged: (name: string, code: string, subject: string, status: string, baseUrl?: string) => {
    const url = (baseUrl || DEFAULT_BASE_URL).replace(/\/$/, "");
    return {
      subject: `Ticket ${code}: ${status}`,
      html: base(`
        ${heading(`Hi ${escapeHtml(name)},`)}
        ${para(`Your ticket <strong>${code}</strong> — "${escapeHtml(subject)}" — is now <strong>${escapeHtml(status)}</strong>.`)}
        ${para("If this does not solve the problem, you can reply from the ticket page and it will go back to the team.")}
        ${ctaButton("View ticket", `${url}/learn/lms/support`)}
        ${signature()}
      `, `Ticket ${code} is now ${status}`, baseUrl),
    };
  },

  ticketStaffAlert: (code: string, subject: string, category: string, priority: string, trainerName: string, reporterName: string, baseUrl?: string) => {
    const url = (baseUrl || DEFAULT_BASE_URL).replace(/\/$/, "");
    return {
      subject: `${priority === "urgent" ? "[URGENT] " : ""}New trainer ticket ${code}: ${subject}`,
      html: base(`
        ${heading("New trainer ticket")}
        ${infoBox([
          { label: "Ticket", value: code },
          { label: "Priority", value: escapeHtml(priority) },
          { label: "Category", value: escapeHtml(category) },
          { label: "Trainer", value: escapeHtml(trainerName) },
          { label: "Raised by", value: escapeHtml(reporterName) },
          { label: "Subject", value: escapeHtml(subject) },
        ])}
        ${ctaButton("Open in admin", `${url}/admin/trainer-tickets`)}
      `, `New ${priority} ticket about ${trainerName}`, baseUrl),
    };
  },

  // ── Workshops ─────────────────────────────────────────────────

  workshopEmailVerification: (
    code: string,
    expiresMinutes = 10,
    workshopTitle = "EEWYLA Practical Workshop",
    baseUrl?: string
  ) => {
    const title = workshopTitle || "EEWYLA Practical Workshop";
    const subject = `Your Verification Code for ${title}: ${code}`;
    const preheader = `Your 6-digit verification code is ${code} (expires in ${expiresMinutes} minutes).`;

    const codeBox = `
      <div style="background-color:#f4f7f2; border:2px dashed #2D5A27; border-radius:8px; padding:24px 16px; text-align:center; margin:24px 0;">
        <div style="font-family:'Courier New',Courier,monospace; font-size:36px; font-weight:bold; letter-spacing:8px; color:#1E3F20; line-height:1;">
          ${escapeHtml(code)}
        </div>
        <p style="font-family:Arial,sans-serif; font-size:12px; color:#5a6e5a; margin:10px 0 0; font-weight:bold;">
          Expires in ${expiresMinutes} minutes
        </p>
      </div>
    `;

    return {
      subject,
      html: base(`
        ${heading("Verify Your Email")}
        ${para("Dear Participant,")}
        ${para(`Thank you for registering for <strong>${escapeHtml(title)}</strong>. Please use the 6-digit verification code below to verify your email and proceed with your registration:`)}
        ${codeBox}
        ${notice("<strong>Security Notice:</strong> Never share this code with anyone. Oriyon International staff will never ask for your verification code.", "warning")}
        ${para("If you did not initiate this registration, you can safely ignore this email.")}
        ${signature()}
      `, preheader, baseUrl),
    };
  },

  workshopRegistrationConfirmed: (
    data: {
      participantName: string;
      workshopTitle: string;
      registrationReference: string;
      paystackReference: string;
      amountKobo: number;
      currency: string;
      paidAt: string | Date;
    },
    baseUrl?: string
  ) => {
    const {
      participantName,
      workshopTitle,
      registrationReference,
      paystackReference,
      amountKobo,
      currency,
      paidAt,
    } = data;

    const displayAmount = (amountKobo / 100).toLocaleString("en-NG", {
      style: "currency",
      currency: currency || "NGN",
    });

    const formattedDate = new Date(paidAt).toLocaleDateString("en-GB", {
      day: "numeric",
      month: "long",
      year: "numeric",
      hour: "2-digit",
      minute: "2-digit",
    });

    const subject = `Confirmed: Registration for ${workshopTitle}`;
    const preheader = `Your seat for ${workshopTitle} is confirmed. Ref: ${registrationReference}`;

    return {
      subject,
      html: base(`
        ${heading("Registration & Payment Confirmed")}
        ${para(`Dear <strong>${escapeHtml(participantName)}</strong>,`)}
        ${para(`Congratulations! Your payment for <strong>${escapeHtml(workshopTitle)}</strong> has been verified successfully. Your seat has been reserved.`)}
        ${infoBox([
          { label: "Participant Name", value: escapeHtml(participantName) },
          { label: "Workshop", value: escapeHtml(workshopTitle) },
          { label: "Registration Ref", value: escapeHtml(registrationReference) },
          { label: "Payment Ref", value: escapeHtml(paystackReference) },
          { label: "Amount Paid", value: displayAmount },
          { label: "Confirmed Date", value: formattedDate },
        ])}
        ${notice("<strong>Important:</strong> Please save this email and keep your Registration Reference handy for check-in on the first day of training.", "info")}
        ${para("Our training team will reach out with the workshop timetable, venue directions, and practical session gear requirements ahead of the start date.")}
        ${signature()}
      `, preheader, baseUrl),
    };
  },

  complaintSubmitted: (
    data: {
      name: string;
      trackingCode: string;
      natureOfComplaint: string;
      description?: string;
    },
    baseUrl?: string
  ) => {
    const { name, trackingCode, natureOfComplaint, description } = data;
    const subject = `Grievance Received: Tracking Code ${trackingCode}`;
    return {
      subject,
      html: base(`
        ${heading(`Thank you, ${escapeHtml(name)}.`)}
        ${para("Your grievance report has been submitted to the Oriyon Grievance Redress Mechanism committee. We treat all submissions seriously and confidentially.")}
        ${infoBox([
          { label: "Tracking Code", value: trackingCode },
          { label: "Category", value: escapeHtml(natureOfComplaint) },
        ])}
        ${description ? notice(`<strong>Summary:</strong> ${escapeHtml(description)}`, "info") : ""}
        ${para("Our committee will investigate and follow up with you. Please retain your tracking code for future reference.")}
        ${signature()}
      `, `Your grievance ${trackingCode} has been received.`, baseUrl),
    };
  },

  shopOrderPlaced: (
    data: {
      customerName: string;
      ref: string;
      total: number;
      items: Array<{ name: string; quantity: number; price: number }>;
    },
    baseUrl?: string
  ) => {
    const { customerName, ref, total, items } = data;
    const formattedTotal = Number(total).toLocaleString("en-NG", {
      style: "currency",
      currency: "NGN",
    });
    const itemsHtml = (items || [])
      .map(
        (i) =>
          `<tr><td style="padding:6px 0; font-size:13px; color:#3d3d3a;">${escapeHtml(i.name)} &times; ${i.quantity}</td><td style="padding:6px 0; text-align:right; font-size:13px; font-weight:bold; color:#0d1f0f;">${(Number(i.price) * i.quantity).toLocaleString("en-NG", { style: "currency", currency: "NGN" })}</td></tr>`
      )
      .join("");

    return {
      subject: `Order Confirmation #${ref}`,
      html: base(`
        ${heading(`Order Confirmed, ${escapeHtml(customerName)}`)}
        ${para("Thank you for your purchase from the Oriyon Shop. Your order is being processed.")}
        ${infoBox([
          { label: "Order Reference", value: ref },
          { label: "Total Amount", value: formattedTotal },
        ])}
        <table cellpadding="0" cellspacing="0" border="0" style="width:100%; margin:16px 0 24px; border-top:1px solid #e2e0d8; border-bottom:1px solid #e2e0d8; padding:12px 0;">
          ${itemsHtml}
        </table>
        ${para("You will receive updates as your items are prepared and dispatched.")}
        ${signature()}
      `, `Order #${ref} confirmed — Oriyon Shop`, baseUrl),
    };
  },

};
