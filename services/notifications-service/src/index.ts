import "dotenv/config";
import express from "express";
import cors from "cors";
import helmet from "helmet";
import morgan from "morgan";
import { drizzle } from "drizzle-orm/postgres-js";
import postgres from "postgres";
import { connectRabbitMQ, consumeEvent } from "./rabbitmq";
import { contactRouter, newsletterRouter } from "./routes/notifications";
import { blogRouter } from "./routes/blog";
import { sendEmail, templates } from "./email";
import { requireInternalSecret } from "./middleware/internalAuth";
import { registerHealthCheck, installCrashHandlers } from "./health";

const app = express();
const PORT = Number(process.env.PORT) || 3005;
// Set HOST=127.0.0.1 on a single server (EC2/PM2) so only the gateway can reach this port.
const HOST = process.env.HOST || "0.0.0.0";

const queryClient = postgres(process.env.DATABASE_URL!, {
  max: 30,
  idle_timeout: 20,
  connect_timeout: 10,
  connection: {
    statement_timeout: 30000, // Max 30s per query in ms to prevent hung connections
    lock_timeout: 10000,      // Max 10s waiting for a lock in ms before failing safely
  },
});
export const db = drizzle(queryClient);

app.use(helmet());
app.use(cors());
app.use(morgan("dev"));
app.use(express.json());

installCrashHandlers("notifications-service");
registerHealthCheck(app, "notifications-service", queryClient);

app.use(requireInternalSecret("notifications-service"));

app.use("/contact", contactRouter);
app.use("/newsletter", newsletterRouter);
app.use("/blog", blogRouter);
app.use("/api/contact", contactRouter); // add this
app.use("/api/newsletter", newsletterRouter); // add this
app.use("/api/blog", blogRouter);

// ─────────────────────────────────────────────
// RABBITMQ CONSUMERS
// ─────────────────────────────────────────────
async function setupConsumers() {
  // ── Applications ──────────────────────────────

  // Application custom email requested → send branded custom email
  await consumeEvent(
    "application.custom_email_requested",
    "notifications.application.custom_email",
    async (payload) => {
      const { email, firstName, subject, body } = payload as any;
      const tpl = templates.customDirectEmail(firstName, subject, body);
      await sendEmail({ to: email, ...tpl });
    },
  );

  // Application submitted → confirmation email to applicant
  await consumeEvent(
    "application.submitted",
    "notifications.application.submitted",
    async (payload) => {
      const { email, firstName } = payload as any;
      const tpl = templates.applicationConfirmation(firstName);
      await sendEmail({ to: email, ...tpl });
    },
  );

  // Application shortlisted → notify applicant
  await consumeEvent(
    "application.shortlisted",
    "notifications.application.shortlisted",
    async (payload) => {
      const { email, firstName, rescued } = payload as any;
      const tpl = rescued
        ? templates.applicationRescued(firstName)
        : templates.applicationShortlisted(firstName);
      await sendEmail({ to: email, ...tpl });
    },
  );

  // Application in rejection review → notify applicant
  await consumeEvent(
    "application.rejection_review",
    "notifications.application.rejection_review",
    async (payload) => {
      const { email, firstName } = payload as any;
      const tpl = templates.applicationRejectionReview(firstName);
      await sendEmail({ to: email, ...tpl });
    },
  );

  // Application approved → send approval confirmation email
  await consumeEvent(
    "application.approved",
    "notifications.application.approved",
    async (payload) => {
      const { email, firstName, approvedRole } = payload as any;
      const tpl = templates.applicationApproved(firstName, approvedRole);
      await sendEmail({ to: email, ...tpl });
    },
  );

  // Application rejected → rejection email
  await consumeEvent(
    "application.rejected",
    "notifications.application.rejected",
    async (payload) => {
      const { email, firstName } = payload as any;
      const tpl = templates.applicationRejected(firstName);
      await sendEmail({ to: email, ...tpl });
    },
  );

  // ── Account Setup ─────────────────────────────

  // New user created by admin → send set-password link
  // Triggered by auth-service after it creates the auth record + setup token
  await consumeEvent(
    "user.setup_requested",
    "notifications.user.setup_requested",
    async (payload) => {
      const { email, firstName, setupLink, token, baseUrl: payloadBaseUrl } = payload as any;
      const frontendUrl = (payloadBaseUrl || process.env.FRONTEND_URL || "https://oriyon.themydee.com").replace(/\/$/, "");

      // If token is provided instead of setupLink, build the link
      const effectiveLink =
        setupLink ||
        `${frontendUrl}/auth/setup?token=${token}`;

      const tpl = templates.accountSetup(firstName || "there", effectiveLink, frontendUrl);
      await sendEmail({ to: email, ...tpl });
    },
  );

  // ── Password Reset ────────────────────────────

  // User requested a password reset → send reset link
  await consumeEvent(
    "auth.password_reset_requested",
    "notifications.auth.password_reset_requested",
    async (payload) => {
      const { email, firstName, token, resetLink: payloadResetLink, baseUrl: payloadBaseUrl } = payload as any;
      const frontendUrl = (payloadBaseUrl || process.env.FRONTEND_URL || "https://oriyon.themydee.com").replace(/\/$/, "");
      const resetLink = payloadResetLink || `${frontendUrl}/auth/reset-password?token=${token}`;
      const tpl = templates.passwordReset(firstName || "there", resetLink, frontendUrl);
      await sendEmail({ to: email, ...tpl });
    },
  );

  // ── LMS ───────────────────────────────────────

  // Lesson completed → milestone email
  // NOTE: lms-service must include email + firstName in the event payload
  await consumeEvent(
    "lesson.completed",
    "notifications.lesson.completed",
    async (payload) => {
      const { email, firstName, lessonTitle, baseUrl } = payload as any;
      if (!email || !firstName) {
        console.warn(
          "[notifications] lesson.completed missing email/firstName — skipping",
        );
        return;
      }
      const tpl = templates.lessonCompleted(firstName, lessonTitle, baseUrl);
      await sendEmail({ to: email, ...tpl });
    },
  );

  // Week completed → congratulations email
  await consumeEvent(
    "week.completed",
    "notifications.week.completed",
    async (payload) => {
      const { email, firstName, weekTitle, baseUrl } = payload as any;
      if (!email || !firstName) {
        console.warn(
          "[notifications] week.completed missing email/firstName — skipping",
        );
        return;
      }
      const tpl = templates.weekCompleted(firstName, weekTitle, baseUrl);
      await sendEmail({ to: email, ...tpl });
    },
  );

  // Exam submitted → exam score and status email
  await consumeEvent(
    "exam.submitted",
    "notifications.exam.submitted",
    async (payload) => {
      const { email, firstName, mcqScore, hasPending, timedOut, sessionId, baseUrl } =
        payload as any;
      if (!email || !firstName) {
        console.warn(
          "[notifications] exam.submitted missing email/firstName — skipping",
        );
        return;
      }
      const tpl = templates.examSubmitted(
        firstName,
        Number(mcqScore ?? 0),
        Boolean(hasPending),
        Boolean(timedOut),
        sessionId ?? "",
        baseUrl,
      );
      await sendEmail({ to: email, ...tpl });
    },
  );

  // Cohort group & physical training notification
  await consumeEvent(
    "cohort.group_notification_requested",
    "notifications.cohort.group_notification",
    async (payload) => {
      const { email, firstName, cohortName, groupName, location, timeRange, practicalDay, baseUrl } = payload as any;
      if (!email || !firstName) {
        console.warn("[notifications] cohort.group_notification_requested missing email/firstName — skipping");
        return;
      }
      const tpl = templates.cohortGroupNotification(
        firstName,
        cohortName || "Cohort 1",
        groupName || "Group Unassigned",
        location || "LAUTECH Ogbomoso",
        timeRange || "9:00 AM – 5:00 PM",
        practicalDay,
        baseUrl
      );
      await sendEmail({ to: email, ...tpl });
    },
  );

  // ── Trainer support tickets ───────────────────

  await consumeEvent("ticket.created", "notifications.ticket.created", async (payload) => {
    const p = payload as any;
    if (p.reporterEmail) {
      const tpl = templates.ticketCreated(p.firstName || p.reporterName || "there", p.code, p.subject, p.trainerName);
      await sendEmail({ to: p.reporterEmail, ...tpl });
    }
    // Optional: alert the programme team (comma-separated addresses)
    const alertTo = (process.env.TICKETS_ALERT_EMAIL || "").split(",").map((e) => e.trim()).filter(Boolean);
    for (const to of alertTo) {
      const tpl = templates.ticketStaffAlert(p.code, p.subject, p.category, p.priority, p.trainerName, p.reporterName);
      await sendEmail({ to, ...tpl });
    }
  });

  await consumeEvent("ticket.replied", "notifications.ticket.replied", async (payload) => {
    const p = payload as any;
    if (!p.reporterEmail) return;
    const firstName = String(p.reporterName || "").split(" ")[0] || "there";
    const tpl = templates.ticketReplied(firstName, p.code, p.subject, p.message, p.status);
    await sendEmail({ to: p.reporterEmail, ...tpl });
  });

  // ── Workshops ─────────────────────────────────

  await consumeEvent(
    "workshop.email_verification_requested",
    "notifications.workshop.email_verification",
    async (payload) => {
      const p = payload as any;
      const email = p.email || p.to;
      if (!email) {
        console.warn("[notifications] workshop.email_verification_requested missing email — skipping");
        return;
      }
      console.log(`[notifications] Processing workshop verification code email for ${email}`);
      const tpl = templates.workshopEmailVerification(
        String(p.code),
        Number(p.expiresMinutes || 10),
        p.workshopTitle || "EEWYLA Practical Workshop",
        p.baseUrl
      );
      await sendEmail({ to: email, ...tpl });
    },
  );

  await consumeEvent(
    "workshop.registration_confirmed",
    "notifications.workshop.registration_confirmed",
    async (payload) => {
      const p = payload as any;
      const email = p.email || p.to;
      if (!email) {
        console.warn("[notifications] workshop.registration_confirmed missing email — skipping");
        return;
      }
      console.log(`[notifications] Processing workshop registration confirmed email for ${email}`);
      const tpl = templates.workshopRegistrationConfirmed(
        {
          participantName: p.participantName || "Participant",
          workshopTitle: p.workshopTitle || "EEWYLA Practical Workshop",
          registrationReference: p.registrationReference || "",
          paystackReference: p.paystackReference || "",
          amountKobo: Number(p.amountKobo || 0),
          currency: p.currency || "NGN",
          paidAt: p.paidAt || new Date().toISOString(),
        },
        p.baseUrl
      );
      await sendEmail({ to: email, ...tpl });
    },
  );

  // INT-05: these two events were published by applications-service but had
  // no consumer, so RabbitMQ dropped them and no confirmation was ever sent.
  // The payload already carries the finished subject and html, built by
  // applications-service with every user-supplied value escaped — the same
  // email its direct-send fallback uses — so it is sent as-is.
  await consumeEvent(
    "workshop.waitlist_confirmed",
    "notifications.workshop.waitlist_confirmed",
    async (payload) => {
      const p = payload as any;
      const email = p.email || p.to;
      if (!email || typeof p.subject !== "string" || typeof p.html !== "string") {
        console.warn("[notifications] workshop.waitlist_confirmed missing email/subject/html — skipping");
        return;
      }
      console.log("[notifications] Processing workshop waitlist confirmation email");
      await sendEmail({ to: email, subject: p.subject, html: p.html });
    },
  );

  // ── Events ────────────────────────────────────

  await consumeEvent(
    "event.registration_confirmed",
    "notifications.event.registration_confirmed",
    async (payload) => {
      const p = payload as any;
      const email = p.email || p.to;
      if (!email || typeof p.subject !== "string" || typeof p.html !== "string") {
        console.warn("[notifications] event.registration_confirmed missing email/subject/html — skipping");
        return;
      }
      console.log(
        `[notifications] Processing event registration confirmation email (ref ${p.registrationReference || "unknown"})`
      );
      await sendEmail({ to: email, subject: p.subject, html: p.html });
    },
  );

  // ── Grievances / Complaints ───────────────────

  await consumeEvent(
    "complaint.submitted",
    "notifications.complaint.submitted",
    async (payload) => {
      const p = payload as any;
      if (!p.email) return;
      console.log(`[notifications] Processing complaint submitted email for ${p.email}`);
      const tpl = templates.complaintSubmitted(
        {
          name: p.name || "Complainant",
          trackingCode: p.trackingCode,
          natureOfComplaint: p.natureOfComplaint,
          description: p.description,
        },
        p.baseUrl
      );
      await sendEmail({ to: p.email, ...tpl });
    },
  );

  // ── Shop Orders ───────────────────────────────

  await consumeEvent(
    "shop.order_placed",
    "notifications.shop.order_placed",
    async (payload) => {
      const p = payload as any;
      if (!p.email) return;
      console.log(`[notifications] Processing shop order placed email for ${p.email}`);
      const tpl = templates.shopOrderPlaced(
        {
          customerName: p.customerName || "Valued Customer",
          ref: p.ref || String(p.orderId || ""),
          total: p.total || 0,
          items: p.items || [],
        },
        p.baseUrl
      );
      await sendEmail({ to: p.email, ...tpl });
    },
  );


  await consumeEvent("ticket.status_changed", "notifications.ticket.status_changed", async (payload) => {
    const p = payload as any;
    if (!p.reporterEmail) return;
    const firstName = String(p.reporterName || "").split(" ")[0] || "there";
    const tpl = templates.ticketStatusChanged(firstName, p.code, p.subject, p.status);
    await sendEmail({ to: p.reporterEmail, ...tpl });
  });
}

async function bootstrap() {
  app.listen(PORT, HOST, () => {
    console.log(`[notifications-service] Running on ${HOST}:${PORT}`);

    if (process.env.RABBITMQ_URL) {
      connectRabbitMQ(process.env.RABBITMQ_URL)
        .then(() => setupConsumers())
        .catch((err) => console.error("[notifications-service] RabbitMQ connection error:", err));
    }
  });
}

bootstrap().catch(console.error);
