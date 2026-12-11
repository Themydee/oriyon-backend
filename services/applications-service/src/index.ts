import "dotenv/config";
import express from "express";
import cors from "cors";
import helmet from "helmet";
import morgan from "morgan";
import { drizzle } from "drizzle-orm/postgres-js";
import postgres from "postgres";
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

import { connectRabbitMQ } from "./rabbitmq";
import applicationsRouter, { runAutoShortlistCheck } from "./routes/applications";
import cooperativeRouter, { runCooperativeMemberIdBackfill } from "./routes/cooperative";
import complaintsRouter from "./routes/complaints";
import workshopsRouter from "./routes/workshops";
import eventsRouter from "./routes/events";
import paymentsRouter, { reconcilePendingPayments } from "./routes/payments";
import fundingDeskRouter from "./routes/fundingDesk";
import idDocumentsRouter from "./routes/idDocuments";
import applicationExportRouter from "./routes/applicationExport";
import verificationRouter from "./routes/verification";
import referralsRouter from "./routes/referrals";
import phoneTestRouter from "./routes/phoneTest";
import cohortReleaseRouter from "./routes/cohortRelease";
import { deleteUnattachedIdDocuments } from "./services/idDocuments";
import { requireInternalSecret } from "./middleware/internalAuth";
import { registerHealthCheck, installCrashHandlers } from "./health";
const app = express();
const PORT = Number(process.env.PORT) || 3004;
// Set HOST=127.0.0.1 on a single server (EC2/PM2) so only the gateway can reach this port.
const HOST = process.env.HOST || "0.0.0.0";

app.use(helmet());
app.use(cors());
app.use(morgan("dev"));
app.use(
  express.json({
    limit: "50mb",
    verify: (req: any, _res, buf) => {
      req.rawBody = buf;
    },
  })
);
app.use(express.urlencoded({ limit: "50mb", extended: true }));

installCrashHandlers("applications-service");
registerHealthCheck(app, "applications-service", queryClient);

app.use(requireInternalSecret("applications-service"));

// ID document upload/view routes go first so "/id-document" is not read as an application id.
app.use("/applications", idDocumentsRouter);
app.use("/api/applications", idDocumentsRouter);
// Export goes before the main router so "/export" is not read as an application id.
app.use("/applications", applicationExportRouter);
app.use("/api/applications", applicationExportRouter);
// Referral link opens and a verifier's own numbers (before the main router,
// whose /:id routes would otherwise see "referrals" as an id).
app.use("/applications", cohortReleaseRouter);
app.use("/api/applications", cohortReleaseRouter);
app.use("/applications", phoneTestRouter);
app.use("/api/applications", phoneTestRouter);
app.use("/applications", referralsRouter);
app.use("/api/applications", referralsRouter);
app.use("/applications", applicationsRouter);
app.use("/api/applications", applicationsRouter); 
app.use("/api/cooperative", cooperativeRouter);
// Applicant Verification Team (routes/verification.ts): scoped, logged, fixed columns.
app.use("/verification", verificationRouter);
app.use("/api/verification", verificationRouter);
app.use("/complaints", complaintsRouter);
app.use("/api/complaints", complaintsRouter);
app.use("/api/workshops", workshopsRouter);
app.use("/workshops", workshopsRouter);
app.use("/api/events", eventsRouter);
app.use("/events", eventsRouter);
app.use("/api/payments", paymentsRouter);
app.use("/payments", paymentsRouter);
app.use("/api/funding-desk", fundingDeskRouter);
app.use("/funding-desk", fundingDeskRouter);

export async function ensureDbColumnsExist() {
  const client = postgres(process.env.DATABASE_URL!);
  try {
    await client.unsafe(`
      ALTER TABLE applications ADD COLUMN IF NOT EXISTS id_type VARCHAR(100);
      ALTER TABLE applications ADD COLUMN IF NOT EXISTS id_document_url TEXT;
      ALTER TABLE applications ADD COLUMN IF NOT EXISTS id_filename VARCHAR(255);
      ALTER TABLE applications ADD COLUMN IF NOT EXISTS id_mime_type VARCHAR(100);
      ALTER TABLE applications ADD COLUMN IF NOT EXISTS id_uploaded_at TIMESTAMP;
      ALTER TABLE applications ADD COLUMN IF NOT EXISTS kyc_status VARCHAR(50) DEFAULT 'pending';
      ALTER TABLE applications ADD COLUMN IF NOT EXISTS kyc_rejection_reason TEXT;
      ALTER TABLE applications ADD COLUMN IF NOT EXISTS approved_role VARCHAR(255);
      ALTER TABLE applications ADD COLUMN IF NOT EXISTS cohort_id UUID;
      ALTER TABLE applications ADD COLUMN IF NOT EXISTS reviewed_by UUID;
      ALTER TABLE applications ADD COLUMN IF NOT EXISTS review_notes TEXT;
      ALTER TABLE applications ADD COLUMN IF NOT EXISTS rejection_reason TEXT;
      ALTER TABLE applications ADD COLUMN IF NOT EXISTS rejected_at TIMESTAMP;
      ALTER TABLE applications ADD COLUMN IF NOT EXISTS archived_at TIMESTAMP;
      ALTER TABLE applications ADD COLUMN IF NOT EXISTS is_deleted BOOLEAN DEFAULT false;
      ALTER TABLE applications ADD COLUMN IF NOT EXISTS deleted_at TIMESTAMP;

      CREATE INDEX IF NOT EXISTS idx_applications_status ON applications(status, is_deleted);
      CREATE INDEX IF NOT EXISTS idx_applications_submitted_at ON applications(submitted_at DESC);
      CREATE INDEX IF NOT EXISTS idx_applications_email ON applications(email);
      CREATE INDEX IF NOT EXISTS idx_applications_cohort_id ON applications(cohort_id);

      -- Applicant state/LGA (state = key from utils/state.ts). See migration 0016.
      ALTER TABLE applications ADD COLUMN IF NOT EXISTS state VARCHAR(100);
      ALTER TABLE applications ADD COLUMN IF NOT EXISTS lga VARCHAR(100);
      CREATE INDEX IF NOT EXISTS idx_applications_state_status ON applications(state, status) WHERE is_deleted = false;

      -- Referral code from /apply?ref=CODE (utils/referral.ts). See migration 0018.
      ALTER TABLE applications ADD COLUMN IF NOT EXISTS referral_code VARCHAR(64);
      CREATE INDEX IF NOT EXISTS idx_applications_referral_code ON applications(referral_code) WHERE referral_code IS NOT NULL;

      -- Data-processing consent time (set by the server on submit). See migration 0019.
      ALTER TABLE applications ADD COLUMN IF NOT EXISTS data_processing_consent_at TIMESTAMP;

      -- Auto-shortlist score and reasons (utils/shortlistRules.ts). See migration 0020.
      ALTER TABLE applications ADD COLUMN IF NOT EXISTS shortlist_score INTEGER;
      ALTER TABLE applications ADD COLUMN IF NOT EXISTS shortlist_reasons JSONB;
      ALTER TABLE applications ADD COLUMN IF NOT EXISTS shortlist_evaluated_at TIMESTAMP;

      -- One row per verification list/view request (routes/verification.ts). See migration 0021.
      CREATE TABLE IF NOT EXISTS verification_access_log (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        user_id VARCHAR(100),
        user_role VARCHAR(50),
        action VARCHAR(20) NOT NULL,
        application_id UUID,
        filters JSONB,
        created_at TIMESTAMP NOT NULL DEFAULT now()
      );
      CREATE INDEX IF NOT EXISTS idx_verification_access_log_application ON verification_access_log (application_id);
      CREATE INDEX IF NOT EXISTS idx_verification_access_log_user_created ON verification_access_log (user_id, created_at);

      -- Verification calls, insert-only: a correction is a new row with corrects_id (routes/verification.ts). See migration 0022.
      CREATE TABLE IF NOT EXISTS application_verifications (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        application_id UUID NOT NULL,
        verifier_id VARCHAR(100),
        verifier_email VARCHAR(255),
        verifier_role VARCHAR(50),
        attempted_at TIMESTAMP NOT NULL,
        channel VARCHAR(50) NOT NULL,
        attempt_result VARCHAR(20) NOT NULL,
        scores JSONB,
        total INTEGER,
        red_flags JSONB,
        suggested_outcome VARCHAR(20),
        outcome VARCHAR(20),
        outcome_reason TEXT,
        notes TEXT,
        rubric_version VARCHAR(50) NOT NULL,
        corrects_id UUID,
        source VARCHAR(20) NOT NULL DEFAULT 'portal',
        created_at TIMESTAMP NOT NULL DEFAULT now()
      );
      CREATE INDEX IF NOT EXISTS idx_application_verifications_app_created ON application_verifications (application_id, created_at DESC);
      CREATE INDEX IF NOT EXISTS idx_application_verifications_verifier_created ON application_verifications (verifier_id, created_at);
      -- Unique: a call can be corrected only once (the latest record is corrected instead).
      CREATE UNIQUE INDEX IF NOT EXISTS idx_application_verifications_corrects ON application_verifications (corrects_id) WHERE corrects_id IS NOT NULL;

      -- One row per application status change, insert-only (utils/statusLog.ts). See migration 0023.
      CREATE TABLE IF NOT EXISTS application_status_log (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        application_id UUID NOT NULL,
        from_status VARCHAR(30),
        to_status VARCHAR(30),
        action VARCHAR(20) NOT NULL,
        source VARCHAR(30) NOT NULL,
        actor_id VARCHAR(100),
        actor_email VARCHAR(255),
        actor_role VARCHAR(50),
        note TEXT,
        created_at TIMESTAMP NOT NULL DEFAULT now()
      );
      CREATE INDEX IF NOT EXISTS idx_application_status_log_app_created ON application_status_log (application_id, created_at);

      -- Applicant SMS opt-out and the message log (messaging/applicantMessages.ts). See migration 0024.
      ALTER TABLE applications ADD COLUMN IF NOT EXISTS sms_opted_out BOOLEAN NOT NULL DEFAULT false;
      ALTER TABLE applications ADD COLUMN IF NOT EXISTS sms_opted_out_at TIMESTAMP;
      CREATE TABLE IF NOT EXISTS applicant_messages (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        application_id UUID NOT NULL,
        channel VARCHAR(20) NOT NULL,
        template VARCHAR(50) NOT NULL,
        dedupe_key VARCHAR(150),
        batch_id UUID,
        recipient_masked VARCHAR(255),
        subject VARCHAR(255),
        status VARCHAR(20) NOT NULL,
        skip_reason VARCHAR(30),
        provider VARCHAR(30),
        provider_message_id VARCHAR(150),
        error TEXT,
        status_log_id UUID,
        sent_by_id VARCHAR(100),
        sent_by_email VARCHAR(255),
        delivered_at TIMESTAMP,
        created_at TIMESTAMP NOT NULL DEFAULT now(),
        updated_at TIMESTAMP NOT NULL DEFAULT now()
      );
      CREATE INDEX IF NOT EXISTS idx_applicant_messages_app_created ON applicant_messages (application_id, created_at);
      CREATE UNIQUE INDEX IF NOT EXISTS idx_applicant_messages_dedupe ON applicant_messages (dedupe_key) WHERE dedupe_key IS NOT NULL;
      CREATE INDEX IF NOT EXISTS idx_applicant_messages_provider_id ON applicant_messages (provider_message_id);

      -- Referral link opens (routes/referrals.ts). See migration 0025.
      CREATE TABLE IF NOT EXISTS referral_clicks (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        code VARCHAR(64) NOT NULL,
        visitor_hash VARCHAR(64) NOT NULL,
        created_at TIMESTAMP NOT NULL DEFAULT now()
      );
      CREATE INDEX IF NOT EXISTS idx_referral_clicks_code_created ON referral_clicks (code, created_at);

      -- Verification scorecard extras and live phone tests (utils/phoneTest.ts). See migration 0026.
      ALTER TABLE application_verifications ADD COLUMN IF NOT EXISTS fare_ngn INTEGER;
      ALTER TABLE application_verifications ADD COLUMN IF NOT EXISTS digital_task VARCHAR(20);
      ALTER TABLE application_verifications ADD COLUMN IF NOT EXISTS phone_test_id UUID;
      CREATE TABLE IF NOT EXISTS verification_phone_tests (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        application_id UUID NOT NULL,
        started_by_id VARCHAR(100),
        started_by_email VARCHAR(255),
        code VARCHAR(10) NOT NULL,
        word VARCHAR(30) NOT NULL,
        open_token_hash VARCHAR(64),
        answers JSONB,
        created_at TIMESTAMP NOT NULL DEFAULT now(),
        expires_at TIMESTAMP NOT NULL,
        opened_at TIMESTAMP,
        submitted_at TIMESTAMP,
        cancelled_at TIMESTAMP
      );
      CREATE INDEX IF NOT EXISTS idx_verification_phone_tests_code ON verification_phone_tests (code, expires_at);
      CREATE INDEX IF NOT EXISTS idx_verification_phone_tests_app_created ON verification_phone_tests (application_id, created_at);
      CREATE INDEX IF NOT EXISTS idx_verification_phone_tests_token ON verification_phone_tests (open_token_hash);

      -- Call bookings for the verification team (utils/verificationBooking.ts). See migration 0027.
      CREATE TABLE IF NOT EXISTS verification_bookings (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        application_id UUID NOT NULL,
        verifier_id VARCHAR(100) NOT NULL,
        verifier_email VARCHAR(255),
        verifier_first_name VARCHAR(100),
        slot_at TIMESTAMP NOT NULL,
        note TEXT,
        created_by_id VARCHAR(100),
        created_by_email VARCHAR(255),
        created_at TIMESTAMP NOT NULL DEFAULT now(),
        replaces_id UUID,
        ended_at TIMESTAMP,
        end_reason VARCHAR(20),
        ended_by_id VARCHAR(100),
        ended_by_email VARCHAR(255),
        cancel_reason TEXT
      );
      CREATE UNIQUE INDEX IF NOT EXISTS idx_verification_bookings_live ON verification_bookings (application_id) WHERE ended_at IS NULL;
      CREATE INDEX IF NOT EXISTS idx_verification_bookings_verifier_slot ON verification_bookings (verifier_id, slot_at);
      CREATE INDEX IF NOT EXISTS idx_verification_bookings_app_created ON verification_bookings (application_id, created_at);
      -- Rebook reasons and admin release (migration 0028).
      ALTER TABLE verification_bookings ADD COLUMN IF NOT EXISTS rebook_category VARCHAR(30);
      ALTER TABLE verification_bookings ADD COLUMN IF NOT EXISTS rebook_note TEXT;
      ALTER TABLE verification_bookings ADD COLUMN IF NOT EXISTS released_at TIMESTAMP;
      ALTER TABLE verification_bookings ADD COLUMN IF NOT EXISTS released_by_id VARCHAR(100);
      ALTER TABLE verification_bookings ADD COLUMN IF NOT EXISTS released_by_email VARCHAR(255);
      ALTER TABLE verification_bookings ADD COLUMN IF NOT EXISTS release_reason TEXT;

      -- Training site changes from the verification page (migration 0029). Insert-only.
      CREATE TABLE IF NOT EXISTS application_site_changes (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        application_id UUID NOT NULL,
        old_site_id VARCHAR(100),
        new_site_id VARCHAR(100) NOT NULL,
        changed_by_id VARCHAR(100) NOT NULL,
        changed_by_email VARCHAR(255),
        changed_by_role VARCHAR(50) NOT NULL,
        note TEXT,
        created_at TIMESTAMP NOT NULL DEFAULT now()
      );
      CREATE INDEX IF NOT EXISTS idx_application_site_changes_app_created ON application_site_changes (application_id, created_at);

      -- EEWYLA Referee Verification System
      ALTER TABLE applications ADD COLUMN IF NOT EXISTS referee_declaration_confirmed BOOLEAN DEFAULT false;
      ALTER TABLE applications ADD COLUMN IF NOT EXISTS referee_declaration_timestamp TIMESTAMP;
      ALTER TABLE applications ADD COLUMN IF NOT EXISTS referee_verification_status VARCHAR(50) DEFAULT 'pending';
      ALTER TABLE applications ADD COLUMN IF NOT EXISTS referee_verified_at TIMESTAMP;
      ALTER TABLE applications ADD COLUMN IF NOT EXISTS is_eligible_for_review BOOLEAN DEFAULT false;

      CREATE TABLE IF NOT EXISTS application_referees (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        application_id UUID NOT NULL REFERENCES applications(id) ON DELETE CASCADE,
        referee_index INTEGER NOT NULL,
        full_name VARCHAR(255) NOT NULL,
        phone VARCHAR(50) NOT NULL,
        normalized_phone VARCHAR(50) NOT NULL,
        email VARCHAR(255),
        relationship VARCHAR(100),
        status VARCHAR(50) NOT NULL DEFAULT 'REF-PENDING',
        status_reason TEXT,
        channel VARCHAR(20) NOT NULL DEFAULT 'whatsapp',
        delivery_status VARCHAR(50) NOT NULL DEFAULT 'pending',
        delivery_timestamp TIMESTAMP,
        initial_message_sent_at TIMESTAMP,
        first_response_at TIMESTAMP,
        response_duration_seconds INTEGER,
        rapid_response_flagged BOOLEAN NOT NULL DEFAULT false,
        reconfirmation_status VARCHAR(50),
        reconfirmation_sent_at TIMESTAMP,
        relationship_category VARCHAR(100),
        relationship_responded_at TIMESTAMP,
        verification_token VARCHAR(128) UNIQUE,
        token_hash VARCHAR(128),
        token_expires_at TIMESTAMP,
        form_submitted_at TIMESTAMP,
        form_vouch_commitment BOOLEAN,
        form_applicant_interest TEXT,
        form_relationship_duration VARCHAR(100),
        is_opted_out BOOLEAN NOT NULL DEFAULT false,
        opted_out_at TIMESTAMP,
        replacement_window_expires_at TIMESTAMP,
        replaced_by_referee_id UUID,
        clarification_sent BOOLEAN NOT NULL DEFAULT false,
        created_at TIMESTAMP NOT NULL DEFAULT now(),
        updated_at TIMESTAMP NOT NULL DEFAULT now()
      );

      CREATE TABLE IF NOT EXISTS referee_verification_audit_logs (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        application_id UUID NOT NULL REFERENCES applications(id) ON DELETE CASCADE,
        referee_id UUID REFERENCES application_referees(id) ON DELETE CASCADE,
        event_type VARCHAR(100) NOT NULL,
        previous_status VARCHAR(50),
        new_status VARCHAR(50),
        reason TEXT,
        metadata JSONB,
        actor VARCHAR(100) NOT NULL DEFAULT 'system',
        timestamp TIMESTAMP NOT NULL DEFAULT now()
      );

      CREATE TABLE IF NOT EXISTS referee_scheduled_jobs (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        application_id UUID NOT NULL REFERENCES applications(id) ON DELETE CASCADE,
        referee_id UUID REFERENCES application_referees(id) ON DELETE CASCADE,
        job_type VARCHAR(100) NOT NULL,
        scheduled_for TIMESTAMP NOT NULL,
        status VARCHAR(50) NOT NULL DEFAULT 'pending',
        attempts INTEGER NOT NULL DEFAULT 0,
        last_error TEXT,
        processed_at TIMESTAMP,
        payload JSONB,
        created_at TIMESTAMP NOT NULL DEFAULT now(),
        updated_at TIMESTAMP NOT NULL DEFAULT now()
      );

      CREATE INDEX IF NOT EXISTS idx_app_referees_app_id ON application_referees(application_id);
      CREATE INDEX IF NOT EXISTS idx_app_referees_norm_phone ON application_referees(normalized_phone);
      CREATE INDEX IF NOT EXISTS idx_app_referees_token ON application_referees(verification_token);
      CREATE INDEX IF NOT EXISTS idx_ref_audit_app_id ON referee_verification_audit_logs(application_id);
      CREATE INDEX IF NOT EXISTS idx_ref_jobs_status_sched ON referee_scheduled_jobs(status, scheduled_for);

      -- EEWYLA Workshop & Payments
      DO $$ BEGIN
        CREATE TYPE workshop_status AS ENUM ('draft', 'published', 'closed');
      EXCEPTION WHEN duplicate_object THEN NULL; END $$;

      DO $$ BEGIN
        CREATE TYPE workshop_registration_status AS ENUM ('incomplete', 'pending_payment', 'paid', 'cancelled', 'expired');
      EXCEPTION WHEN duplicate_object THEN NULL; END $$;

      DO $$ BEGIN
        CREATE TYPE workshop_payment_status AS ENUM ('unpaid', 'pending', 'success', 'failed', 'refunded');
      EXCEPTION WHEN duplicate_object THEN NULL; END $$;

      DO $$ BEGIN
        CREATE TYPE workshop_payment_attempt_status AS ENUM ('pending', 'success', 'failed', 'abandoned');
      EXCEPTION WHEN duplicate_object THEN NULL; END $$;

      CREATE TABLE IF NOT EXISTS workshops (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        slug VARCHAR(255) NOT NULL UNIQUE,
        title VARCHAR(255) NOT NULL,
        description TEXT,
        currency VARCHAR(10) NOT NULL DEFAULT 'NGN',
        member_price INTEGER NOT NULL DEFAULT 500000,
        standard_price INTEGER NOT NULL DEFAULT 7000000,
        status workshop_status NOT NULL DEFAULT 'published',
        registration_availability BOOLEAN NOT NULL DEFAULT true,
        start_date TIMESTAMP,
        end_date TIMESTAMP,
        venue VARCHAR(255),
        metadata JSONB,
        created_at TIMESTAMP NOT NULL DEFAULT now(),
        updated_at TIMESTAMP NOT NULL DEFAULT now()
      );

      CREATE INDEX IF NOT EXISTS idx_workshops_slug ON workshops(slug);
      CREATE INDEX IF NOT EXISTS idx_workshops_status ON workshops(status, registration_availability);

      -- Physical Workshop (5,000 for members, 70,000 for non-members)
      INSERT INTO workshops (
        slug, title, description, currency, member_price, standard_price,
        status, registration_availability, venue, metadata
      ) VALUES (
        'physical-goat-training',
        '1-Day Physical Goat Farming Workshop',
        'Hands-on physical masterclass on goat farming, housing, feed compounding, health, and value addition touring select LGAs across Oyo State.',
        'NGN', 500000, 7000000, 'published', true,
        'Touring Select LGAs across Oyo State',
        '{"type": "physical", "certificateIncluded": true, "fieldPractical": true}'::jsonb
      )
      ON CONFLICT (slug) DO UPDATE SET
        title = EXCLUDED.title,
        member_price = EXCLUDED.member_price,
        standard_price = EXCLUDED.standard_price,
        venue = EXCLUDED.venue,
        status = EXCLUDED.status,
        registration_availability = EXCLUDED.registration_availability;

      -- Online Master Class (Free for members, 35,000 for non-members)
      INSERT INTO workshops (
        slug, title, description, currency, member_price, standard_price,
        status, registration_availability, venue, metadata
      ) VALUES (
        'online-goat-training',
        '1-Day Online Goat Farming Master Class',
        'Interactive online masterclass on fundamentals of goat farming, value-added products, and additional income streams.',
        'NGN', 0, 3500000, 'published', true,
        'Live Online Session (Zoom / Webinar)',
        '{"type": "online", "certificateIncluded": true, "recordingAvailable": true}'::jsonb
      )
      ON CONFLICT (slug) DO UPDATE SET
        title = EXCLUDED.title,
        member_price = EXCLUDED.member_price,
        standard_price = EXCLUDED.standard_price,
        venue = EXCLUDED.venue,
        status = EXCLUDED.status,
        registration_availability = EXCLUDED.registration_availability;

      -- Backwards compatibility alias for eewyla-goat-training
      INSERT INTO workshops (
        slug, title, description, currency, member_price, standard_price,
        status, registration_availability, venue, metadata
      ) VALUES (
        'eewyla-goat-training',
        '1-Day Physical Goat Farming Workshop',
        'Hands-on physical masterclass on goat farming touring select LGAs across Oyo State.',
        'NGN', 500000, 7000000, 'published', true,
        'Touring Select LGAs across Oyo State',
        '{"type": "physical"}'::jsonb
      )
      ON CONFLICT (slug) DO UPDATE SET
        title = EXCLUDED.title,
        member_price = EXCLUDED.member_price,
        standard_price = EXCLUDED.standard_price,
        venue = EXCLUDED.venue,
        status = EXCLUDED.status,
        registration_availability = EXCLUDED.registration_availability;


      CREATE TABLE IF NOT EXISTS workshop_registrations (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        workshop_id UUID NOT NULL REFERENCES workshops(id) ON DELETE RESTRICT,
        participant_name VARCHAR(255) NOT NULL,
        email VARCHAR(255) NOT NULL,
        phone VARCHAR(50),
        email_verified_at TIMESTAMP NOT NULL,
        eligible BOOLEAN NOT NULL,
        eligibility_source VARCHAR(50) NOT NULL,
        eligibility_record_id TEXT,
        eligibility_decision_timestamp TIMESTAMP NOT NULL DEFAULT now(),
        amount INTEGER NOT NULL,
        currency VARCHAR(10) NOT NULL DEFAULT 'NGN',
        status workshop_registration_status NOT NULL DEFAULT 'pending_payment',
        payment_status workshop_payment_status NOT NULL DEFAULT 'unpaid',
        additional_details JSONB,
        created_at TIMESTAMP NOT NULL DEFAULT now(),
        updated_at TIMESTAMP NOT NULL DEFAULT now()
      );

      CREATE INDEX IF NOT EXISTS idx_workshop_reg_lookup ON workshop_registrations(workshop_id, email);
      CREATE INDEX IF NOT EXISTS idx_workshop_reg_status ON workshop_registrations(status, payment_status);

      CREATE TABLE IF NOT EXISTS workshop_payments (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        registration_id UUID NOT NULL REFERENCES workshop_registrations(id) ON DELETE CASCADE,
        reference VARCHAR(100) NOT NULL UNIQUE,
        amount INTEGER NOT NULL,
        currency VARCHAR(10) NOT NULL DEFAULT 'NGN',
        status workshop_payment_attempt_status NOT NULL DEFAULT 'pending',
        paystack_transaction_id VARCHAR(100),
        authorization_url TEXT,
        initialized_at TIMESTAMP NOT NULL DEFAULT now(),
        verified_at TIMESTAMP,
        paid_at TIMESTAMP,
        metadata JSONB,
        created_at TIMESTAMP NOT NULL DEFAULT now(),
        updated_at TIMESTAMP NOT NULL DEFAULT now()
      );

      CREATE INDEX IF NOT EXISTS idx_workshop_payments_ref ON workshop_payments(reference);

      CREATE TABLE IF NOT EXISTS workshop_email_challenges (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        email VARCHAR(255) NOT NULL,
        workshop_slug VARCHAR(255) NOT NULL,
        code_hash VARCHAR(255) NOT NULL,
        expires_at TIMESTAMP NOT NULL,
        attempts INTEGER NOT NULL DEFAULT 0,
        max_attempts INTEGER NOT NULL DEFAULT 5,
        used BOOLEAN NOT NULL DEFAULT false,
        used_at TIMESTAMP,
        ip_address VARCHAR(100),
        created_at TIMESTAMP NOT NULL DEFAULT now()
      );

      CREATE INDEX IF NOT EXISTS idx_workshop_challenge_email ON workshop_email_challenges(email, workshop_slug, used, expires_at);

      CREATE TABLE IF NOT EXISTS workshop_webhook_events (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        event_id VARCHAR(255) NOT NULL UNIQUE,
        event_type VARCHAR(100) NOT NULL,
        reference VARCHAR(100),
        status VARCHAR(50) NOT NULL DEFAULT 'processed',
        payload JSONB NOT NULL,
        processed_at TIMESTAMP NOT NULL DEFAULT now(),
        created_at TIMESTAMP NOT NULL DEFAULT now()
      );

      CREATE INDEX IF NOT EXISTS idx_workshop_webhook_events_id ON workshop_webhook_events(event_id);

      CREATE TABLE IF NOT EXISTS course_waitlist (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        course_title VARCHAR(255) NOT NULL,
        course_slug VARCHAR(255) NOT NULL,
        full_name VARCHAR(255) NOT NULL,
        email VARCHAR(255) NOT NULL,
        phone VARCHAR(50),
        status VARCHAR(50) NOT NULL DEFAULT 'active',
        metadata JSONB,
        created_at TIMESTAMP NOT NULL DEFAULT now(),
        updated_at TIMESTAMP NOT NULL DEFAULT now()
      );

      CREATE UNIQUE INDEX IF NOT EXISTS idx_course_waitlist_course_email ON course_waitlist (course_slug, email);
      CREATE INDEX IF NOT EXISTS idx_course_waitlist_status ON course_waitlist (status);
      CREATE TABLE IF NOT EXISTS payments (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        reference VARCHAR(120) NOT NULL UNIQUE,
        category VARCHAR(50) NOT NULL,
        business_entity_id TEXT NOT NULL,
        amount_kobo INTEGER NOT NULL,
        currency VARCHAR(10) NOT NULL DEFAULT 'NGN',
        customer_email VARCHAR(255) NOT NULL,
        status VARCHAR(50) NOT NULL DEFAULT 'pending',
        provider VARCHAR(50) NOT NULL DEFAULT 'paystack',
        paystack_transaction_id VARCHAR(100),
        authorization_url TEXT,
        idempotency_key VARCHAR(120),
        metadata JSONB,
        initialized_at TIMESTAMP NOT NULL DEFAULT now(),
        verified_at TIMESTAMP,
        paid_at TIMESTAMP,
        reconciled_at TIMESTAMP,
        reconciliation_notes TEXT,
        created_at TIMESTAMP NOT NULL DEFAULT now(),
        updated_at TIMESTAMP NOT NULL DEFAULT now()
      );

      CREATE INDEX IF NOT EXISTS idx_payments_reference ON payments(reference);
      CREATE INDEX IF NOT EXISTS idx_payments_category_status ON payments(category, status);
      CREATE INDEX IF NOT EXISTS idx_payments_business_entity ON payments(business_entity_id);
      CREATE INDEX IF NOT EXISTS idx_payments_customer_email ON payments(customer_email);
      CREATE INDEX IF NOT EXISTS idx_payments_initialized_at ON payments(initialized_at);

      -- Backfill historical workshop payments into unified ledger
      INSERT INTO payments (reference, category, business_entity_id, amount_kobo, currency, customer_email, status, paystack_transaction_id, authorization_url, metadata, initialized_at, verified_at, paid_at, created_at, updated_at)
      SELECT 
        wp.reference,
        'workshop',
        wp.registration_id::text,
        wp.amount,
        wp.currency,
        COALESCE(wr.email, 'unknown@oriyoninternational.com'),
        wp.status::text,
        wp.paystack_transaction_id,
        wp.authorization_url,
        wp.metadata,
        wp.initialized_at,
        wp.verified_at,
        wp.paid_at,
        wp.created_at,
        wp.updated_at
      FROM workshop_payments wp
      LEFT JOIN workshop_registrations wr ON wr.id = wp.registration_id
      ON CONFLICT (reference) DO NOTHING;

      -- Backfill historical cooperative payments into unified ledger
      INSERT INTO payments (reference, category, business_entity_id, amount_kobo, currency, customer_email, status, metadata, initialized_at, verified_at, created_at, updated_at)
      SELECT 
        cp.reference,
        CASE WHEN cp.reference LIKE 'COOP-CONTRIB-%' THEN 'cooperative_contribution' ELSE 'cooperative_registration_fee' END,
        cp.member_id::text,
        cp.amount,
        cp.currency,
        COALESCE(cm.email, 'unknown@oriyoninternational.com'),
        cp.status::text,
        cp.metadata,
        cp.created_at,
        cp.updated_at,
        cp.created_at,
        cp.updated_at
      FROM cooperative_payments cp
      LEFT JOIN cooperative_members cm ON cm.id = cp.member_id
      ON CONFLICT (reference) DO NOTHING;

      -- EEWYLA Public Events (Week 12 Agribusiness Guest Seminars)
      CREATE TABLE IF NOT EXISTS event_registrations (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        event_slug VARCHAR(100) NOT NULL,
        registration_reference VARCHAR(100) NOT NULL UNIQUE,
        full_name VARCHAR(255) NOT NULL,
        gender VARCHAR(50) NOT NULL,
        email VARCHAR(255) NOT NULL,
        age INTEGER NOT NULL,
        created_at TIMESTAMP NOT NULL DEFAULT now(),
        updated_at TIMESTAMP NOT NULL DEFAULT now()
      );

      CREATE UNIQUE INDEX IF NOT EXISTS idx_event_registrations_slug_email ON event_registrations (event_slug, email);
      CREATE INDEX IF NOT EXISTS idx_event_registrations_slug ON event_registrations (event_slug);
      CREATE INDEX IF NOT EXISTS idx_event_registrations_created_at ON event_registrations (created_at DESC);

      -- ORIYON FUNDING DESK TABLES
      CREATE TABLE IF NOT EXISTS funding_opportunities (
        id VARCHAR(120) PRIMARY KEY,
        slug VARCHAR(255) NOT NULL UNIQUE,
        title VARCHAR(255) NOT NULL,
        summary TEXT NOT NULL,
        full_description TEXT,
        issuer JSONB NOT NULL,
        category VARCHAR(100) NOT NULL,
        geography VARCHAR(150),
        eligible_countries JSONB,
        target_beneficiaries JSONB,
        currency VARCHAR(10) DEFAULT 'USD',
        funding_min INTEGER,
        funding_max INTEGER,
        funding_amount_disclosed BOOLEAN DEFAULT true,
        funding_amount_notes TEXT,
        funding_type VARCHAR(100),
        eligibility_criteria JSONB,
        application_requirements JSONB,
        practical_next_steps JSONB,
        opening_date VARCHAR(50),
        closing_date VARCHAR(50),
        has_unknown_deadline BOOLEAN DEFAULT false,
        is_rolling_deadline BOOLEAN DEFAULT false,
        official_application_url TEXT NOT NULL,
        source_url TEXT,
        status VARCHAR(50) NOT NULL DEFAULT 'draft',
        verified_by VARCHAR(150),
        verified_at TIMESTAMP,
        verification_notes TEXT,
        re_verification_due_date VARCHAR(50),
        created_by VARCHAR(255),
        updated_by VARCHAR(255),
        created_at TIMESTAMP NOT NULL DEFAULT now(),
        updated_at TIMESTAMP NOT NULL DEFAULT now()
      );

      CREATE INDEX IF NOT EXISTS idx_funding_opportunities_status ON funding_opportunities(status);
      CREATE INDEX IF NOT EXISTS idx_funding_opportunities_category ON funding_opportunities(category);

      CREATE TABLE IF NOT EXISTS funding_materials (
        id VARCHAR(120) PRIMARY KEY,
        slug VARCHAR(255) NOT NULL UNIQUE,
        title VARCHAR(255) NOT NULL,
        description TEXT NOT NULL,
        category VARCHAR(100) NOT NULL,
        file_type VARCHAR(50) NOT NULL,
        file_size VARCHAR(50),
        download_url TEXT NOT NULL,
        target_audience VARCHAR(255),
        tags JSONB,
        is_featured BOOLEAN DEFAULT false,
        status VARCHAR(50) NOT NULL DEFAULT 'published',
        download_count INTEGER DEFAULT 0,
        created_at TIMESTAMP NOT NULL DEFAULT now(),
        updated_at TIMESTAMP NOT NULL DEFAULT now()
      );

      CREATE INDEX IF NOT EXISTS idx_funding_materials_status ON funding_materials(status);
      CREATE INDEX IF NOT EXISTS idx_funding_materials_category ON funding_materials(category);

      CREATE TABLE IF NOT EXISTS funding_subscribers (
        id VARCHAR(120) PRIMARY KEY,
        email VARCHAR(255) NOT NULL UNIQUE,
        full_name VARCHAR(255),
        source VARCHAR(100) DEFAULT 'Funding Desk Library',
        consented_at TIMESTAMP NOT NULL DEFAULT now()
      );

      CREATE TABLE IF NOT EXISTS funding_audit_logs (
        id VARCHAR(120) PRIMARY KEY,
        opportunity_id VARCHAR(120),
        actor_email VARCHAR(255) NOT NULL,
        action VARCHAR(50) NOT NULL,
        previous_status VARCHAR(50),
        new_status VARCHAR(50),
        notes TEXT,
        timestamp TIMESTAMP NOT NULL DEFAULT now()
      );

      -- Private Government ID storage (U1). See services/idDocuments.ts.
      CREATE TABLE IF NOT EXISTS application_id_documents (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        application_id UUID,
        data BYTEA NOT NULL,
        mime_type VARCHAR(50) NOT NULL,
        size_bytes INTEGER NOT NULL,
        sha256 VARCHAR(64) NOT NULL,
        created_at TIMESTAMP NOT NULL DEFAULT now(),
        attached_at TIMESTAMP
      );
      CREATE INDEX IF NOT EXISTS idx_app_id_documents_application ON application_id_documents (application_id);
      CREATE INDEX IF NOT EXISTS idx_app_id_documents_unattached ON application_id_documents (created_at) WHERE application_id IS NULL;
      CREATE TABLE IF NOT EXISTS id_document_access_log (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        document_id UUID NOT NULL,
        application_id UUID NOT NULL,
        accessed_by VARCHAR(100),
        accessed_role VARCHAR(50),
        accessed_at TIMESTAMP NOT NULL DEFAULT now()
      );
      CREATE INDEX IF NOT EXISTS idx_id_document_access_log_application ON id_document_access_log (application_id);

      -- One row per applicant CSV export (routes/applicationExport.ts). See migration 0017.
      CREATE TABLE IF NOT EXISTS application_export_log (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        exported_by VARCHAR(100),
        exported_by_email VARCHAR(255),
        exported_by_role VARCHAR(50),
        filters JSONB NOT NULL,
        columns JSONB NOT NULL,
        row_count INTEGER NOT NULL DEFAULT 0,
        outcome VARCHAR(20) NOT NULL DEFAULT 'started',
        error TEXT,
        started_at TIMESTAMP NOT NULL DEFAULT now(),
        finished_at TIMESTAMP
      );
      CREATE INDEX IF NOT EXISTS idx_application_export_log_started_at ON application_export_log (started_at);
      ALTER TABLE applications ADD COLUMN IF NOT EXISTS id_document_id UUID;

    `);

    // Safe partial unique indexes on active applications (non-fatal if duplicates exist on live DB)
    try {
      await client.unsafe(`
        CREATE UNIQUE INDEX IF NOT EXISTS applications_email_active_idx ON applications (email) WHERE is_deleted = false;
        CREATE UNIQUE INDEX IF NOT EXISTS applications_phone_active_idx ON applications (phone) WHERE is_deleted = false;
      `);
      console.log("[applications-service] Safe partial unique indexes on applications (email/phone) verified.");
    } catch (idxErr: any) {
      console.warn("[applications-service] Note: Unique index creation on applications (email/phone) deferred:", idxErr.message);
    }

    console.log("[applications-service] Database columns, workshop tables, and performance indexes verified successfully.");
  } catch (err) {
    console.error("[applications-service] Migration error:", err);
  } finally {
    await client.end();
  }
}

async function bootstrap() {
  app.listen(PORT, HOST, () => {
    console.log(`[applications-service] Running on ${HOST}:${PORT}`);

    ensureDbColumnsExist().catch(err => console.error("[applications-service] DB schema init error:", err));

    if (process.env.RABBITMQ_URL) {
      connectRabbitMQ(process.env.RABBITMQ_URL)
        .catch(err => console.error("[applications-service] RabbitMQ connection error:", err));
    }

    // Run backfill for existing cooperative members missing IDs
    runCooperativeMemberIdBackfill().catch(err => {
      console.error("[Cooperative ID Backfill Error]:", err);
    });

    // Run auto-shortlist check once on startup, then every 10 minutes
    runAutoShortlistCheck().catch(err => {
      console.error("[Auto-Shortlist Startup Error]:", err);
    });

    const TEN_MINUTES = 10 * 60 * 1000;
    setInterval(() => {
      runAutoShortlistCheck().catch(err => {
        console.error("[Auto-Shortlist Scheduler Error]:", err);
      });
    }, TEN_MINUTES);

    // Delete ID uploads that were never attached to an application (24h+).
    const ONE_HOUR = 60 * 60 * 1000;
    setInterval(() => {
      deleteUnattachedIdDocuments()
        .then((n) => { if (n > 0) console.log(`[id-document] Removed ${n} unattached upload(s).`); })
        .catch((err) => console.error("[id-document] Clean-up error:", err?.message || err));
    }, ONE_HOUR);
  });
}

if (require.main === module) {
  bootstrap().catch(console.error);
}
