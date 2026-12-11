  import {
    pgTable,
    uuid,
    varchar,
    text,
    timestamp,
    boolean,
    pgEnum,
    integer,
    jsonb,
    uniqueIndex,
    index,
  } from "drizzle-orm/pg-core";
  import { sql } from "drizzle-orm";

  export const applicationStatusEnum = pgEnum("application_status", [
    "pending",
    "shortlisted",
    "approved",
    "rejection_review",
    "rejected",
    "archived",
  ]);

  export const applications = pgTable("applications", {
    id: uuid("id").primaryKey().defaultRandom(),

    // ── PERSONAL INFORMATION ──
    firstName: varchar("first_name", { length: 100 }).notNull(),
    lastName: varchar("last_name", { length: 100 }).notNull(),
    email: varchar("email", { length: 255 }).notNull(),
    phone: varchar("phone", { length: 20 }).notNull(),
    age: varchar("age", { length: 10 }),
    gender: varchar("gender", { length: 20 }),
    address: text("address"),
    // State key from utils/state.ts (e.g. "oyo", "abuja (fct)"); null = unknown,
    // needs manual review. LGA as the applicant gave it.
    state: varchar("state", { length: 100 }),
    lga: varchar("lga", { length: 100 }),
    hasID: varchar("has_id", { length: 10 }),
    idType: varchar("id_type", { length: 100 }),
    idDocumentUrl: text("id_document_url"),
    idFilename: varchar("id_filename", { length: 255 }),
    idMimeType: varchar("id_mime_type", { length: 100 }),
    idUploadedAt: timestamp("id_uploaded_at"),
    // Private upload in application_id_documents (created at startup in index.ts).
    // New applications use this; id_document_url is only for older records.
    idDocumentId: uuid("id_document_id"),
    kycStatus: varchar("kyc_status", { length: 50 }).default("pending"),
    kycRejectionReason: text("kyc_rejection_reason"),
    businessName: varchar("business_name", { length: 150 }),
    isCoop: varchar("is_coop", { length: 10 }),
    isCommunityMember: varchar("is_community_member", { length: 10 }),
    joinCoop: varchar("join_coop", { length: 10 }),

    // ── EDUCATION ──
    educationLevel: varchar("education_level", { length: 50 }),
    fieldOfStudy: varchar("field_of_study", { length: 100 }),
    graduationYear: varchar("graduation_year", { length: 20 }),
    institution: varchar("institution", { length: 150 }),

    // ── EXPERIENCE ──
    hasGoatExperience: varchar("has_goat_experience", { length: 10 }),
    goatExperienceRating: varchar("goat_experience_rating", { length: 5 }),
    ownsGoatFarm: varchar("owns_goat_farm", { length: 10 }),
    yearsOperated: varchar("years_operated", { length: 20 }),
    highestAnimals: varchar("highest_animals", { length: 20 }),

    // ── DIGITAL LITERACY ──
    isDigitallyLiterate: varchar("is_digitally_literate", { length: 10 }),
    digitalLiteracyRating: varchar("digital_literacy_rating", { length: 5 }),
    internetUsage: text("internet_usage"),
  devices: text("devices"), // stors JSON string array
    onlineTraining: varchar("online_training", { length: 10 }),
    platformExperience: text("platform_experience"),
    toolConfidence: text("tool_confidence"),

    // ── HOUSEHOLD & FINANCIAL ──
    isBreadwinner: varchar("is_breadwinner", { length: 10 }),
    hasDependants: varchar("has_dependants", { length: 10 }),
    dependantsDetail: text("dependants_detail"),
    dependantsSchoolAge: varchar("dependants_school_age", { length: 10 }),
    hasDisabledInHousehold: varchar("has_disabled_in_household", { length: 10 }),
    disabledDetail: text("disabled_detail"),

    // ── MOTIVATION & COMMITMENT ──
    benefitedBefore: varchar("benefited_before", { length: 10 }),
    benefitedDetail: text("benefited_detail"),
    biggestChallenge: text("biggest_challenge"), // stored as JSON string array
    whyJoin: text("why_join"),
    hopesToAchieve: text("hopes_to_achieve"),
    willingTraceability: varchar("willing_traceability", { length: 10 }),
    hasAccess: text("has_access"), // stored as JSON string array
    willingChampion: varchar("willing_champion", { length: 10 }),
    willingDonate: varchar("willing_donate", { length: 10 }),
    committedFullTraining: varchar("committed_full_training", { length: 10 }),

    // ── TRAINING SITE & COMMUTE ──
    // trainingSiteId matches a site id in the frontend's lib/sitesData.ts (the same
    // ids stored in users.physical_site_id); copied to the user on approval.
    trainingSiteId: varchar("training_site_id", { length: 100 }),
    financiallyAbleToConvey: varchar("financially_able_to_convey", { length: 10 }),

    // ── REFERENCES & DECLARATION ──
    reference1: text("reference1"),
    reference2: text("reference2"),
    understandsCredit: boolean("understands_credit").default(false),
    declarationConfirmed: boolean("declaration_confirmed").default(false),
    // Server time when the applicant ticked the data-processing consent on /apply.
    // Null = not recorded (applied before this column existed, or an old cached form).
    dataProcessingConsentAt: timestamp("data_processing_consent_at"),
    refereeDeclarationConfirmed: boolean("referee_declaration_confirmed").default(false).notNull(),
    refereeDeclarationTimestamp: timestamp("referee_declaration_timestamp"),
    refereeVerificationStatus: varchar("referee_verification_status", { length: 50 }).default("pending").notNull(),
    refereeVerifiedAt: timestamp("referee_verified_at"),
    isEligibleForReview: boolean("is_eligible_for_review").default(false).notNull(),

    // ── REFERRAL ──
    // Code from /apply?ref=CODE, in capitals (utils/referral.ts); null = none or invalid.
    referralCode: varchar("referral_code", { length: 64 }),

    // ── AUTO-SHORTLIST RECORD (utils/shortlistRules.ts) ──
    // Score and reasons from the shortlisting rules, recorded on submit, by the
    // 10-minute check, or by scripts/backfill-shortlist-reasons. Record only:
    // status is decided elsewhere.
    shortlistScore: integer("shortlist_score"),
    shortlistReasons: jsonb("shortlist_reasons"),
    shortlistEvaluatedAt: timestamp("shortlist_evaluated_at"),

    // ── DESIRED TRAINEE ROLES ──
    desiredRoleOption1: varchar("desired_role_option_1", { length: 255 }),
    desiredRoleOption2: varchar("desired_role_option_2", { length: 255 }),
    approvedRole: varchar("approved_role", { length: 255 }),

    // ── ADMIN ──
    status: applicationStatusEnum("status").notNull().default("pending"),

    cohortId: uuid("cohort_id"),

    reviewedBy: uuid("reviewed_by"),

    reviewNotes: text("review_notes"),

    rejectionReason: text("rejection_reason"),

    rejectedAt: timestamp("rejected_at"),

    archivedAt: timestamp("archived_at"),

    isDeleted: boolean("is_deleted").notNull().default(false),

    deletedAt: timestamp("deleted_at"),

    // The applicant replied STOP to an SMS (migration 0024). No SMS after that.
    smsOptedOut: boolean("sms_opted_out").notNull().default(false),

    smsOptedOutAt: timestamp("sms_opted_out_at"),

    submittedAt: timestamp("submitted_at").notNull().defaultNow(),

    updatedAt: timestamp("updated_at").notNull().defaultNow(),
  }, (table) => ({
    emailActiveIdx: uniqueIndex("applications_email_active_idx")
      .on(table.email)
      .where(sql`${table.isDeleted} = false`),
    phoneActiveIdx: uniqueIndex("applications_phone_active_idx")
      .on(table.phone)
      .where(sql`${table.isDeleted} = false`),
    stateStatusIdx: index("idx_applications_state_status")
      .on(table.state, table.status)
      .where(sql`${table.isDeleted} = false`),
    referralCodeIdx: index("idx_applications_referral_code")
      .on(table.referralCode)
      .where(sql`${table.referralCode} IS NOT NULL`),
  }));


  export const cooperatives = pgTable("cooperatives", {
  id: uuid("id").primaryKey().defaultRandom(),
  name: varchar("name", { length: 255 }).notNull().unique(),
  state: varchar("state", { length: 100 }).notNull(),
  description: text("description"),
  locationId: varchar("location_id", { length: 100 }),
  regionId: varchar("region_id", { length: 100 }),
  zone: varchar("zone", { length: 150 }),
  lga: varchar("lga", { length: 100 }),
  isActive: boolean("is_active").notNull().default(true),
  whatsappLink: varchar("whatsapp_link", { length: 255 }),
  registrationFee: integer("registration_fee").default(2000),
  monthlyContribution: integer("monthly_contribution").default(2000),
  registrationStatus: varchar("registration_status", { length: 50 }).notNull().default("formal"),
  createdAt: timestamp("created_at").notNull().defaultNow(),
  updatedAt: timestamp("updated_at").notNull().defaultNow(),
});

export const cooperativeStatusEnum = pgEnum("cooperative_status", [
  "active",
  "inactive",
]);

export const cooperativeMembers = pgTable("cooperative_members", {
  id: uuid("id").primaryKey().defaultRandom(),
  applicationId: uuid("application_id").references(() => applications.id),
  cooperativeId: uuid("cooperative_id").references(() => cooperatives.id),

  // Pre-filled from application — no re-entry needed (optional to support direct entries)
  firstName: varchar("first_name", { length: 100 }),
  lastName: varchar("last_name", { length: 100 }),
  email: varchar("email", { length: 255 }),
  phone: varchar("phone", { length: 20 }).notNull(),
  address: text("address"),

  // Cooperative-specific and spreadsheet fields
  memberId: varchar("member_id", { length: 50 }),
  fullName: varchar("full_name", { length: 255 }),
  gender: varchar("gender", { length: 20 }),
  dateOfBirth: varchar("date_of_birth", { length: 50 }),
  lga: varchar("lga", { length: 100 }),
  zoneCluster: varchar("zone_cluster", { length: 150 }),
  locationId: varchar("location_id", { length: 100 }),
  regionId: varchar("region_id", { length: 100 }),
  occupation: varchar("occupation", { length: 150 }),
  livestockType: text("livestock_type"), // goats, cattle, poultry etc.
  yearsOfExperience: varchar("years_of_experience", { length: 50 }),
  idType: varchar("id_type", { length: 100 }),
  idNumber: varchar("id_number", { length: 100 }),
  nextOfKinName: varchar("next_of_kin_name", { length: 150 }),
  nextOfKinPhone: varchar("next_of_kin_phone", { length: 50 }),
  registrationFeePaid: varchar("registration_fee_paid", { length: 10 }), // "YES" / "NO"
  monthlyContributionAmount: varchar("monthly_contribution_amount", { length: 50 }),
  attendanceCommitment: varchar("attendance_commitment", { length: 10 }), // "YES" / "NO"
  qualifiedForTraining: varchar("qualified_for_training", { length: 10 }), // "YES" / "NO"
  whatsappNumber: varchar("whatsapp_number", { length: 50 }),
  signature: text("signature"),
  remarks: text("remarks"),

  // Constitution agreement (Section 3 & 5)
  agreesToConstitution: boolean("agrees_to_constitution").notNull().default(false),
  willingToContribute: boolean("willing_to_contribute").notNull().default(false),

  status: cooperativeStatusEnum("status").notNull().default("active"),
  joinedAt: timestamp("joined_at").notNull().defaultNow(),
  updatedAt: timestamp("updated_at").notNull().defaultNow(),
});

export const paymentStatusEnum = pgEnum("payment_status", ["pending", "success", "failed"]);

export const cooperativePayments = pgTable("cooperative_payments", {
  id: uuid("id").primaryKey().defaultRandom(),
  memberId: uuid("member_id").references(() => cooperativeMembers.id).notNull(),
  amount: integer("amount").notNull(), // Amount paid in minor unit (kobo)
  currency: varchar("currency", { length: 10 }).default("NGN").notNull(),
  reference: varchar("reference", { length: 100 }).notNull().unique(), // Paystack txn reference
  status: paymentStatusEnum("status").default("pending").notNull(),
  metadata: jsonb("metadata"), // Raw response details from Paystack
  createdAt: timestamp("created_at").notNull().defaultNow(),
  updatedAt: timestamp("updated_at").notNull().defaultNow(),
});

export const complaints = pgTable("complaints", {
  id: uuid("id").primaryKey().defaultRandom(),
  trackingCode: varchar("tracking_code", { length: 50 }).notNull().unique(),
  name: varchar("name", { length: 150 }).notNull(),
  email: varchar("email", { length: 255 }).notNull(),
  phone: varchar("phone", { length: 20 }).notNull(),
  natureOfComplaint: varchar("nature_of_complaint", { length: 150 }).notNull(),
  dateOfIncident: varchar("date_of_incident", { length: 50 }).notNull(),
  description: text("description").notNull(),
  evidence: text("evidence"), // Base64 data URI
  evidenceFilename: varchar("evidence_filename", { length: 255 }),
  evidenceMimeType: varchar("evidence_mime_type", { length: 100 }),
  status: varchar("status", { length: 50 }).notNull().default("pending"),
  createdAt: timestamp("created_at").notNull().defaultNow(),
  updatedAt: timestamp("updated_at").notNull().defaultNow(),
});

export const announcements = pgTable("announcements", {
  id: uuid("id").primaryKey().defaultRandom(),
  cooperativeId: uuid("cooperative_id").references(() => cooperatives.id).notNull(),
  title: varchar("title", { length: 255 }).notNull(),
  content: text("content").notNull(),
  level: varchar("level", { length: 50 }).notNull().default("cooperative"), // "global", "state", "zone", "lga", "cooperative"
  targetAudience: varchar("target_audience", { length: 50 }).default("all"), // "all", "trainers", "trainees"
  imageUrl: text("image_url"),
  isPinned: boolean("is_pinned").default(false),
  postedBy: varchar("posted_by", { length: 150 }).notNull(),
  createdAt: timestamp("created_at").notNull().defaultNow(),
  updatedAt: timestamp("updated_at").notNull().defaultNow(),
});
// ─── REFEREE VERIFICATION SYSTEM ─────────────────────────────────────────────

export const applicationReferees = pgTable("application_referees", {
  id: uuid("id").primaryKey().defaultRandom(),
  applicationId: uuid("application_id").notNull().references(() => applications.id, { onDelete: "cascade" }),
  refereeIndex: integer("referee_index").notNull(), // 1 or 2
  fullName: varchar("full_name", { length: 255 }).notNull(),
  phone: varchar("phone", { length: 50 }).notNull(),
  normalizedPhone: varchar("normalized_phone", { length: 50 }).notNull(),
  email: varchar("email", { length: 255 }),
  relationship: varchar("relationship", { length: 100 }),
  status: varchar("status", { length: 50 }).notNull().default("REF-PENDING"),
  statusReason: text("status_reason"),
  channel: varchar("channel", { length: 20 }).default("whatsapp").notNull(),
  deliveryStatus: varchar("delivery_status", { length: 50 }).default("pending").notNull(),
  deliveryTimestamp: timestamp("delivery_timestamp"),
  initialMessageSentAt: timestamp("initial_message_sent_at"),
  firstResponseAt: timestamp("first_response_at"),
  responseDurationSeconds: integer("response_duration_seconds"),
  rapidResponseFlagged: boolean("rapid_response_flagged").default(false).notNull(),
  reconfirmationStatus: varchar("reconfirmation_status", { length: 50 }),
  reconfirmationSentAt: timestamp("reconfirmation_sent_at"),
  relationshipCategory: varchar("relationship_category", { length: 100 }),
  relationshipRespondedAt: timestamp("relationship_responded_at"),
  verificationToken: varchar("verification_token", { length: 128 }).unique(),
  tokenHash: varchar("token_hash", { length: 128 }),
  tokenExpiresAt: timestamp("token_expires_at"),
  formSubmittedAt: timestamp("form_submitted_at"),
  formVouchCommitment: boolean("form_vouch_commitment"),
  formApplicantInterest: text("form_applicant_interest"),
  formRelationshipDuration: varchar("form_relationship_duration", { length: 100 }),
  isOptedOut: boolean("is_opted_out").default(false).notNull(),
  optedOutAt: timestamp("opted_out_at"),
  replacementWindowExpiresAt: timestamp("replacement_window_expires_at"),
  replacedByRefereeId: uuid("replaced_by_referee_id"),
  clarificationSent: boolean("clarification_sent").default(false).notNull(),
  createdAt: timestamp("created_at").notNull().defaultNow(),
  updatedAt: timestamp("updated_at").notNull().defaultNow(),
});

export const refereeVerificationAuditLogs = pgTable("referee_verification_audit_logs", {
  id: uuid("id").primaryKey().defaultRandom(),
  applicationId: uuid("application_id").notNull().references(() => applications.id, { onDelete: "cascade" }),
  refereeId: uuid("referee_id").references(() => applicationReferees.id, { onDelete: "cascade" }),
  eventType: varchar("event_type", { length: 100 }).notNull(),
  previousStatus: varchar("previous_status", { length: 50 }),
  newStatus: varchar("new_status", { length: 50 }),
  reason: text("reason"),
  metadata: jsonb("metadata"),
  actor: varchar("actor", { length: 100 }).default("system").notNull(),
  timestamp: timestamp("timestamp").notNull().defaultNow(),
});

export const refereeScheduledJobs = pgTable("referee_scheduled_jobs", {
  id: uuid("id").primaryKey().defaultRandom(),
  applicationId: uuid("application_id").notNull().references(() => applications.id, { onDelete: "cascade" }),
  refereeId: uuid("referee_id").references(() => applicationReferees.id, { onDelete: "cascade" }),
  jobType: varchar("job_type", { length: 100 }).notNull(),
  scheduledFor: timestamp("scheduled_for").notNull(),
  status: varchar("status", { length: 50 }).notNull().default("pending"),
  attempts: integer("attempts").notNull().default(0),
  lastError: text("last_error"),
  processedAt: timestamp("processed_at"),
  payload: jsonb("payload"),
  createdAt: timestamp("created_at").notNull().defaultNow(),
  updatedAt: timestamp("updated_at").notNull().defaultNow(),
});

// ─────────────────────────────────────────────
// EEWYLA WORKSHOP & PAYMENTS
// ─────────────────────────────────────────────

export const workshopStatusEnum = pgEnum("workshop_status", [
  "draft",
  "published",
  "closed",
]);

export const workshopRegistrationStatusEnum = pgEnum("workshop_registration_status", [
  "incomplete",
  "pending_payment",
  "paid",
  "cancelled",
  "expired",
]);

export const workshopPaymentStatusEnum = pgEnum("workshop_payment_status", [
  "unpaid",
  "pending",
  "success",
  "failed",
  "refunded",
]);

export const workshopPaymentAttemptStatusEnum = pgEnum("workshop_payment_attempt_status", [
  "pending",
  "success",
  "failed",
  "abandoned",
]);

export const workshops = pgTable("workshops", {
  id: uuid("id").primaryKey().defaultRandom(),
  slug: varchar("slug", { length: 255 }).notNull().unique(),
  title: varchar("title", { length: 255 }).notNull(),
  description: text("description"),
  currency: varchar("currency", { length: 10 }).notNull().default("NGN"),
  memberPrice: integer("member_price").notNull().default(0), // ₦0 Free in kobo
  standardPrice: integer("standard_price").notNull().default(3500000), // ₦35,000 in kobo
  status: workshopStatusEnum("status").notNull().default("published"),
  registrationAvailability: boolean("registration_availability").notNull().default(true),
  startDate: timestamp("start_date"),
  endDate: timestamp("end_date"),
  venue: varchar("venue", { length: 255 }),
  metadata: jsonb("metadata"),
  createdAt: timestamp("created_at").notNull().defaultNow(),
  updatedAt: timestamp("updated_at").notNull().defaultNow(),
});

export const workshopRegistrations = pgTable("workshop_registrations", {
  id: uuid("id").primaryKey().defaultRandom(),
  workshopId: uuid("workshop_id").references(() => workshops.id).notNull(),
  participantName: varchar("participant_name", { length: 255 }).notNull(),
  email: varchar("email", { length: 255 }).notNull(),
  phone: varchar("phone", { length: 50 }),
  emailVerifiedAt: timestamp("email_verified_at").notNull(),
  eligible: boolean("eligible").notNull(),
  eligibilitySource: varchar("eligibility_source", { length: 50 }).notNull(), // "APPROVED_TRAINEE", "ACTIVE_COOPERATIVE_MEMBER", "BOTH", "NONE"
  eligibilityRecordId: text("eligibility_record_id"),
  eligibilityDecisionTimestamp: timestamp("eligibility_decision_timestamp").notNull().defaultNow(),
  amount: integer("amount").notNull(), // In kobo, immutable once created
  currency: varchar("currency", { length: 10 }).notNull().default("NGN"),
  status: workshopRegistrationStatusEnum("status").notNull().default("pending_payment"),
  paymentStatus: workshopPaymentStatusEnum("payment_status").notNull().default("unpaid"),
  additionalDetails: jsonb("additional_details"),
  createdAt: timestamp("created_at").notNull().defaultNow(),
  updatedAt: timestamp("updated_at").notNull().defaultNow(),
});

export const workshopPayments = pgTable("workshop_payments", {
  id: uuid("id").primaryKey().defaultRandom(),
  registrationId: uuid("registration_id").references(() => workshopRegistrations.id).notNull(),
  reference: varchar("reference", { length: 100 }).notNull().unique(), // Paystack reference
  amount: integer("amount").notNull(), // In kobo
  currency: varchar("currency", { length: 10 }).notNull().default("NGN"),
  status: workshopPaymentAttemptStatusEnum("status").notNull().default("pending"),
  paystackTransactionId: varchar("paystack_transaction_id", { length: 100 }),
  authorizationUrl: text("authorization_url"),
  initializedAt: timestamp("initialized_at").notNull().defaultNow(),
  verifiedAt: timestamp("verified_at"),
  paidAt: timestamp("paid_at"),
  metadata: jsonb("metadata"),
  createdAt: timestamp("created_at").notNull().defaultNow(),
  updatedAt: timestamp("updated_at").notNull().defaultNow(),
});

export const workshopEmailChallenges = pgTable("workshop_email_challenges", {
  id: uuid("id").primaryKey().defaultRandom(),
  email: varchar("email", { length: 255 }).notNull(),
  workshopSlug: varchar("workshop_slug", { length: 255 }).notNull(),
  codeHash: varchar("code_hash", { length: 255 }).notNull(),
  expiresAt: timestamp("expires_at").notNull(),
  attempts: integer("attempts").notNull().default(0),
  maxAttempts: integer("max_attempts").notNull().default(5),
  used: boolean("used").notNull().default(false),
  usedAt: timestamp("used_at"),
  ipAddress: varchar("ip_address", { length: 100 }),
  createdAt: timestamp("created_at").notNull().defaultNow(),
});

export const workshopWebhookEvents = pgTable("workshop_webhook_events", {
  id: uuid("id").primaryKey().defaultRandom(),
  eventId: varchar("event_id", { length: 255 }).notNull().unique(),
  eventType: varchar("event_type", { length: 100 }).notNull(),
  reference: varchar("reference", { length: 100 }),
  status: varchar("status", { length: 50 }).notNull().default("processed"),
  payload: jsonb("payload").notNull(),
  processedAt: timestamp("processed_at").notNull().defaultNow(),
  createdAt: timestamp("created_at").notNull().defaultNow(),
});

export const courseWaitlist = pgTable("course_waitlist", {
  id: uuid("id").primaryKey().defaultRandom(),
  courseTitle: varchar("course_title", { length: 255 }).notNull(),
  courseSlug: varchar("course_slug", { length: 255 }).notNull(),
  fullName: varchar("full_name", { length: 255 }).notNull(),
  email: varchar("email", { length: 255 }).notNull(),
  phone: varchar("phone", { length: 50 }),
  status: varchar("status", { length: 50 }).notNull().default("active"),
  metadata: jsonb("metadata"),
  createdAt: timestamp("created_at").notNull().defaultNow(),
  updatedAt: timestamp("updated_at").notNull().defaultNow(),
});

// ─────────────────────────────────────────────
// UNIFIED PLATFORM PAYMENTS REGISTRY
// Master audit and reconciliation ledger for all business categories
// ─────────────────────────────────────────────

export const paymentCategoryEnum = pgEnum("payment_category", [
  "workshop",
  "cooperative_registration_fee",
  "cooperative_contribution",
  "shop_order",
]);

export const paymentLifecycleStatusEnum = pgEnum("payment_lifecycle_status", [
  "pending",
  "success",
  "failed",
  "abandoned",
  "duplicate_paid_review",
  "refunded",
]);

export const payments = pgTable("payments", {
  id: uuid("id").primaryKey().defaultRandom(),
  reference: varchar("reference", { length: 120 }).notNull().unique(),
  category: varchar("category", { length: 50 }).notNull(), // "workshop", "cooperative_registration_fee", "cooperative_contribution", "shop_order"
  businessEntityId: text("business_entity_id").notNull(), // Links to registration.id, member.id, or order.ref
  amountKobo: integer("amount_kobo").notNull(), // Immutable expected minor unit
  currency: varchar("currency", { length: 10 }).notNull().default("NGN"),
  customerEmail: varchar("customer_email", { length: 255 }).notNull(),
  status: varchar("status", { length: 50 }).notNull().default("pending"),
  provider: varchar("provider", { length: 50 }).notNull().default("paystack"),
  paystackTransactionId: varchar("paystack_transaction_id", { length: 100 }),
  authorizationUrl: text("authorization_url"),
  idempotencyKey: varchar("idempotency_key", { length: 120 }),
  metadata: jsonb("metadata"),
  initializedAt: timestamp("initialized_at").notNull().defaultNow(),
  verifiedAt: timestamp("verified_at"),
  paidAt: timestamp("paid_at"),
  reconciledAt: timestamp("reconciled_at"),
  reconciliationNotes: text("reconciliation_notes"),
  createdAt: timestamp("created_at").notNull().defaultNow(),
  updatedAt: timestamp("updated_at").notNull().defaultNow(),
});

// ─────────────────────────────────────────────
// PUBLIC EVENT REGISTRATIONS
// EEWYLA Week 12 Guest Seminars & Public Community Gatherings
// ─────────────────────────────────────────────
export const eventRegistrations = pgTable(
  "event_registrations",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    eventSlug: varchar("event_slug", { length: 100 }).notNull(),
    registrationReference: varchar("registration_reference", { length: 100 }).notNull().unique(),
    fullName: varchar("full_name", { length: 255 }).notNull(),
    gender: varchar("gender", { length: 50 }).notNull(), // "Male" | "Female" | "Prefer not to say"
    email: varchar("email", { length: 255 }).notNull(),
    age: integer("age").notNull(),
    createdAt: timestamp("created_at").notNull().defaultNow(),
    updatedAt: timestamp("updated_at").notNull().defaultNow(),
  },
  (table) => ({
    eventEmailUniqueIdx: uniqueIndex("idx_event_registrations_slug_email").on(
      table.eventSlug,
      table.email
    ),
  })
);

// ─────────────────────────────────────────────
// ORIYON FUNDING DESK DATABASE SCHEMAS
// PostgreSQL Persistence for Opportunities & Materials
// ─────────────────────────────────────────────

export const fundingOpportunities = pgTable(
  "funding_opportunities",
  {
    id: varchar("id", { length: 120 }).primaryKey(),
    slug: varchar("slug", { length: 255 }).notNull().unique(),
    title: varchar("title", { length: 255 }).notNull(),
    summary: text("summary").notNull(),
    fullDescription: text("full_description"),
    issuer: jsonb("issuer").notNull(), // { id, name, website, country, issuerType, isVerified }
    category: varchar("category", { length: 100 }).notNull(),
    geography: varchar("geography", { length: 150 }),
    eligibleCountries: jsonb("eligible_countries"),
    targetBeneficiaries: jsonb("target_beneficiaries"),
    currency: varchar("currency", { length: 10 }).default("USD"),
    fundingMin: integer("funding_min"),
    fundingMax: integer("funding_max"),
    fundingAmountDisclosed: boolean("funding_amount_disclosed").default(true),
    fundingAmountNotes: text("funding_amount_notes"),
    fundingType: varchar("funding_type", { length: 100 }),
    eligibilityCriteria: jsonb("eligibility_criteria"),
    applicationRequirements: jsonb("application_requirements"),
    practicalNextSteps: jsonb("practical_next_steps"),
    openingDate: varchar("opening_date", { length: 50 }),
    closingDate: varchar("closing_date", { length: 50 }),
    hasUnknownDeadline: boolean("has_unknown_deadline").default(false),
    isRollingDeadline: boolean("is_rolling_deadline").default(false),
    officialApplicationUrl: text("official_application_url").notNull(),
    sourceUrl: text("source_url"),
    status: varchar("status", { length: 50 }).notNull().default("draft"),
    verifiedBy: varchar("verified_by", { length: 150 }),
    verifiedAt: timestamp("verified_at"),
    verificationNotes: text("verification_notes"),
    reVerificationDueDate: varchar("re_verification_due_date", { length: 50 }),
    createdBy: varchar("created_by", { length: 255 }),
    updatedBy: varchar("updated_by", { length: 255 }),
    createdAt: timestamp("created_at").notNull().defaultNow(),
    updatedAt: timestamp("updated_at").notNull().defaultNow(),
  },
  (table) => ({
    fundingStatusIdx: uniqueIndex("idx_funding_opp_status_slug").on(table.status, table.slug),
  })
);

export const fundingMaterials = pgTable(
  "funding_materials",
  {
    id: varchar("id", { length: 120 }).primaryKey(),
    slug: varchar("slug", { length: 255 }).notNull().unique(),
    title: varchar("title", { length: 255 }).notNull(),
    description: text("description").notNull(),
    category: varchar("category", { length: 100 }).notNull(),
    fileType: varchar("file_type", { length: 50 }).notNull(),
    fileSize: varchar("file_size", { length: 50 }),
    downloadUrl: text("download_url").notNull(),
    targetAudience: varchar("target_audience", { length: 255 }),
    tags: jsonb("tags"),
    isFeatured: boolean("is_featured").default(false),
    status: varchar("status", { length: 50 }).notNull().default("published"),
    downloadCount: integer("download_count").default(0),
    createdAt: timestamp("created_at").notNull().defaultNow(),
    updatedAt: timestamp("updated_at").notNull().defaultNow(),
  }
);

export const fundingSubscribers = pgTable(
  "funding_subscribers",
  {
    id: varchar("id", { length: 120 }).primaryKey(),
    email: varchar("email", { length: 255 }).notNull().unique(),
    fullName: varchar("full_name", { length: 255 }),
    source: varchar("source", { length: 100 }).default("Funding Desk Library"),
    consentedAt: timestamp("consented_at").notNull().defaultNow(),
  }
);

export const fundingAuditLogs = pgTable(
  "funding_audit_logs",
  {
    id: varchar("id", { length: 120 }).primaryKey(),
    opportunityId: varchar("opportunity_id", { length: 120 }),
    actorEmail: varchar("actor_email", { length: 255 }).notNull(),
    action: varchar("action", { length: 50 }).notNull(),
    previousStatus: varchar("previous_status", { length: 50 }),
    newStatus: varchar("new_status", { length: 50 }),
    notes: text("notes"),
    timestamp: timestamp("timestamp").notNull().defaultNow(),
  }
);





// ─────────────────────────────────────────────
// Applicant verification and export logs (migrations 0017, 0021, 0022)
//
// These tables are written with raw SQL in routes/applicationExport.ts and
// routes/verification.ts. They are declared here so schema.ts describes the
// whole database. Keep them in step with the migrations and the start-up DDL
// in src/index.ts.
// ─────────────────────────────────────────────

// One row per CSV export, written before any data is sent (migration 0017).
export const applicationExportLog = pgTable(
  "application_export_log",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    exportedBy: varchar("exported_by", { length: 100 }),
    exportedByEmail: varchar("exported_by_email", { length: 255 }),
    exportedByRole: varchar("exported_by_role", { length: 50 }),
    filters: jsonb("filters").notNull(),
    columns: jsonb("columns").notNull(),
    rowCount: integer("row_count").notNull().default(0),
    outcome: varchar("outcome", { length: 20 }).notNull().default("started"),
    error: text("error"),
    startedAt: timestamp("started_at").notNull().defaultNow(),
    finishedAt: timestamp("finished_at"),
  },
  (table) => ({
    startedAtIdx: index("idx_application_export_log_started_at").on(table.startedAt),
  })
);

// One row per verification list, view or history read (migration 0021).
export const verificationAccessLog = pgTable(
  "verification_access_log",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    userId: varchar("user_id", { length: 100 }),
    userRole: varchar("user_role", { length: 50 }),
    action: varchar("action", { length: 20 }).notNull(),
    applicationId: uuid("application_id"),
    filters: jsonb("filters"),
    createdAt: timestamp("created_at").notNull().defaultNow(),
  },
  (table) => ({
    applicationIdx: index("idx_verification_access_log_application").on(table.applicationId),
    userCreatedIdx: index("idx_verification_access_log_user_created").on(table.userId, table.createdAt),
  })
);

// Verification calls, insert-only (migration 0022). A correction is a new row
// whose correctsId points at the row it replaces; each row can be corrected once.
export const applicationVerifications = pgTable(
  "application_verifications",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    applicationId: uuid("application_id").notNull(),
    verifierId: varchar("verifier_id", { length: 100 }),
    verifierEmail: varchar("verifier_email", { length: 255 }),
    verifierRole: varchar("verifier_role", { length: 50 }),
    attemptedAt: timestamp("attempted_at").notNull(),
    channel: varchar("channel", { length: 50 }).notNull(),
    attemptResult: varchar("attempt_result", { length: 20 }).notNull(),
    scores: jsonb("scores"),
    total: integer("total"),
    redFlags: jsonb("red_flags"),
    suggestedOutcome: varchar("suggested_outcome", { length: 20 }),
    outcome: varchar("outcome", { length: 20 }),
    outcomeReason: text("outcome_reason"),
    notes: text("notes"),
    rubricVersion: varchar("rubric_version", { length: 50 }).notNull(),
    correctsId: uuid("corrects_id"),
    // Scorecard extras (migration 0026): fare per return trip in whole naira
    // as the applicant stated it (not a payment), the phone test result and
    // the phone test it refers to.
    fareNgn: integer("fare_ngn"),
    digitalTask: varchar("digital_task", { length: 20 }),
    phoneTestId: uuid("phone_test_id"),
    source: varchar("source", { length: 20 }).notNull().default("portal"),
    createdAt: timestamp("created_at").notNull().defaultNow(),
  },
  (table) => ({
    appCreatedIdx: index("idx_application_verifications_app_created").on(table.applicationId, table.createdAt.desc()),
    verifierCreatedIdx: index("idx_application_verifications_verifier_created").on(table.verifierId, table.createdAt),
    correctsIdx: uniqueIndex("idx_application_verifications_corrects")
      .on(table.correctsId)
      .where(sql`${table.correctsId} IS NOT NULL`),
  })
);

// Live phone tests on verification calls (migration 0026, utils/phoneTest.ts).
// Never deleted; a new test for the same applicant sets cancelled_at on the old.
export const verificationPhoneTests = pgTable(
  "verification_phone_tests",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    applicationId: uuid("application_id").notNull(),
    startedById: varchar("started_by_id", { length: 100 }),
    startedByEmail: varchar("started_by_email", { length: 255 }),
    code: varchar("code", { length: 10 }).notNull(),
    word: varchar("word", { length: 30 }).notNull(),
    openTokenHash: varchar("open_token_hash", { length: 64 }),
    answers: jsonb("answers"),
    createdAt: timestamp("created_at").notNull().defaultNow(),
    expiresAt: timestamp("expires_at").notNull(),
    openedAt: timestamp("opened_at"),
    submittedAt: timestamp("submitted_at"),
    cancelledAt: timestamp("cancelled_at"),
  },
  (table) => ({
    codeIdx: index("idx_verification_phone_tests_code").on(table.code, table.expiresAt),
    appCreatedIdx: index("idx_verification_phone_tests_app_created").on(table.applicationId, table.createdAt),
    tokenIdx: index("idx_verification_phone_tests_token").on(table.openTokenHash),
  })
);

// Call bookings for the verification team (migration 0027,
// utils/verificationBooking.ts). Never deleted; at most one open row per
// applicant. Moving a booking ends the old row and adds one with replaces_id.
export const verificationBookings = pgTable(
  "verification_bookings",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    applicationId: uuid("application_id").notNull(),
    verifierId: varchar("verifier_id", { length: 100 }).notNull(),
    verifierEmail: varchar("verifier_email", { length: 255 }),
    // Shown to colleagues ("Booked by Aisha"); looked up from user-service when booking.
    verifierFirstName: varchar("verifier_first_name", { length: 100 }),
    slotAt: timestamp("slot_at").notNull(),
    note: text("note"),
    createdById: varchar("created_by_id", { length: 100 }),
    createdByEmail: varchar("created_by_email", { length: 255 }),
    createdAt: timestamp("created_at").notNull().defaultNow(),
    replacesId: uuid("replaces_id"),
    endedAt: timestamp("ended_at"),
    endReason: varchar("end_reason", { length: 20 }),
    endedById: varchar("ended_by_id", { length: 100 }),
    endedByEmail: varchar("ended_by_email", { length: 255 }),
    cancelReason: text("cancel_reason"),
    // Set on the old row when a booking is rebooked (end_reason "moved"):
    // why the call time changed (migration 0028).
    rebookCategory: varchar("rebook_category", { length: 30 }),
    rebookNote: text("rebook_note"),
    // An admin released the applicant from this verifier (migration 0028).
    // Released rows no longer give anyone the applicant.
    releasedAt: timestamp("released_at"),
    releasedById: varchar("released_by_id", { length: 100 }),
    releasedByEmail: varchar("released_by_email", { length: 255 }),
    releaseReason: text("release_reason"),
  },
  (table) => ({
    liveIdx: uniqueIndex("idx_verification_bookings_live")
      .on(table.applicationId)
      .where(sql`${table.endedAt} IS NULL`),
    verifierSlotIdx: index("idx_verification_bookings_verifier_slot").on(table.verifierId, table.slotAt),
    appCreatedIdx: index("idx_verification_bookings_app_created").on(table.applicationId, table.createdAt),
  })
);

// One row per application status change, insert-only (migration 0023,
// utils/statusLog.ts).
export const applicationStatusLog = pgTable(
  "application_status_log",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    applicationId: uuid("application_id").notNull(),
    fromStatus: varchar("from_status", { length: 30 }),
    toStatus: varchar("to_status", { length: 30 }),
    action: varchar("action", { length: 20 }).notNull(),
    source: varchar("source", { length: 30 }).notNull(),
    actorId: varchar("actor_id", { length: 100 }),
    actorEmail: varchar("actor_email", { length: 255 }),
    actorRole: varchar("actor_role", { length: 50 }),
    note: text("note"),
    createdAt: timestamp("created_at").notNull().defaultNow(),
  },
  (table) => ({
    appCreatedIdx: index("idx_application_status_log_app_created").on(table.applicationId, table.createdAt),
  })
);

// Every message sent (or deliberately not sent) to an applicant: status SMS,
// missed-call SMS, direct and bulk email (migration 0024,
// messaging/applicantMessages.ts). Rows are never deleted; only the delivery
// fields change when the provider reports back.
export const applicantMessages = pgTable(
  "applicant_messages",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    applicationId: uuid("application_id").notNull(),
    channel: varchar("channel", { length: 20 }).notNull(),
    template: varchar("template", { length: 50 }).notNull(),
    // Stops the same message going twice (retries, double clicks). Null for email.
    dedupeKey: varchar("dedupe_key", { length: 150 }),
    batchId: uuid("batch_id"),
    recipientMasked: varchar("recipient_masked", { length: 255 }),
    subject: varchar("subject", { length: 255 }),
    status: varchar("status", { length: 20 }).notNull(),
    skipReason: varchar("skip_reason", { length: 30 }),
    provider: varchar("provider", { length: 30 }),
    providerMessageId: varchar("provider_message_id", { length: 150 }),
    error: text("error"),
    statusLogId: uuid("status_log_id"),
    sentById: varchar("sent_by_id", { length: 100 }),
    sentByEmail: varchar("sent_by_email", { length: 255 }),
    deliveredAt: timestamp("delivered_at"),
    createdAt: timestamp("created_at").notNull().defaultNow(),
    updatedAt: timestamp("updated_at").notNull().defaultNow(),
  },
  (table) => ({
    appCreatedIdx: index("idx_applicant_messages_app_created").on(table.applicationId, table.createdAt),
    dedupeIdx: uniqueIndex("idx_applicant_messages_dedupe")
      .on(table.dedupeKey)
      .where(sql`${table.dedupeKey} IS NOT NULL`),
    providerIdIdx: index("idx_applicant_messages_provider_id").on(table.providerMessageId),
  })
);

// Referral link opens: one row each time someone opens /apply?ref=CODE (the
// website sends it once per browser session). No IP address is stored:
// visitor_hash is a one-way hash of a random browser id, the code and the
// day, so a visitor is counted once per code per day and can't be traced.
// Migration 0025; see routes/referrals.ts.
export const referralClicks = pgTable(
  "referral_clicks",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    code: varchar("code", { length: 64 }).notNull(),
    visitorHash: varchar("visitor_hash", { length: 64 }).notNull(),
    createdAt: timestamp("created_at").notNull().defaultNow(),
  },
  (table) => ({
    codeCreatedIdx: index("idx_referral_clicks_code_created").on(table.code, table.createdAt),
  })
);

// Training site changes made on the verification page (migration 0029,
// routes/verification.ts). Insert-only: one row per change.
export const applicationSiteChanges = pgTable(
  "application_site_changes",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    applicationId: uuid("application_id").notNull(),
    oldSiteId: varchar("old_site_id", { length: 100 }),
    newSiteId: varchar("new_site_id", { length: 100 }).notNull(),
    changedById: varchar("changed_by_id", { length: 100 }).notNull(),
    changedByEmail: varchar("changed_by_email", { length: 255 }),
    changedByRole: varchar("changed_by_role", { length: 50 }).notNull(),
    note: text("note"),
    createdAt: timestamp("created_at").notNull().defaultNow(),
  },
  (table) => ({
    appCreatedIdx: index("idx_application_site_changes_app_created").on(table.applicationId, table.createdAt),
  })
);
