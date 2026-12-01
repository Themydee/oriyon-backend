import nodemailer, { Transporter } from "nodemailer";

// EMAIL_PROVIDER=smtp sends workshop/event emails through an SMTP account
// (e.g. Gmail with an App Password) instead of Resend. Same settings as
// notifications-service: SMTP_HOST, SMTP_PORT, SMTP_USER, SMTP_PASS,
// EMAIL_FROM, EMAIL_REPLY_TO.
export const USE_SMTP = (process.env.EMAIL_PROVIDER || "").toLowerCase() === "smtp";

let transport: Transporter | null = null;

function getTransport(): Transporter {
  if (!transport) {
    const port = Number(process.env.SMTP_PORT || 465);
    transport = nodemailer.createTransport({
      host: process.env.SMTP_HOST || "smtp.gmail.com",
      port,
      secure: port === 465,
      auth: { user: process.env.SMTP_USER, pass: process.env.SMTP_PASS },
    });
  }
  return transport;
}

// Throws on failure so callers keep their existing error handling.
export async function sendViaSmtp(from: string, to: string, subject: string, html: string): Promise<void> {
  const replyTo = process.env.EMAIL_REPLY_TO || undefined;
  await getTransport().sendMail({ from, to, subject, html, ...(replyTo ? { replyTo } : {}) });
}
