import {
  pgTable,
  uuid,
  varchar,
  text,
  timestamp,
  boolean,
  integer,
  pgEnum,
  jsonb,
  uniqueIndex,
} from "drizzle-orm/pg-core";

export const roleEnum = pgEnum("role", ["trainee", "trainer", "coordinator", "lead_trainer", "admin", "sub_admin", "cooperative", "corper"]);

export const users = pgTable("users", {
  id:        uuid("id").primaryKey(), 
  email:     varchar("email", { length: 255 }).notNull().unique(),
  firstName: varchar("first_name", { length: 100 }).notNull(),
  lastName:  varchar("last_name", { length: 100 }).notNull(),
  phone:     varchar("phone", { length: 20 }),
  address:   text("address"),
  role:      varchar("role", { length: 50 }).notNull().default("trainee"),
  gender:    varchar("gender", { length: 20 }),
  age:       integer("age"),
  dateOfBirth: timestamp("date_of_birth"),
  assignedState: varchar("assigned_state", { length: 100 }),
  assignedLga: varchar("assigned_lga", { length: 100 }),
  assignedZone: varchar("assigned_zone", { length: 150 }),
  physicalSiteId: varchar("physical_site_id", { length: 100 }),
  isCooperativeOnly: boolean("is_cooperative_only").notNull().default(false),
  isActive:  boolean("is_active").notNull().default(true),
  blacklistReason: text("blacklist_reason"),
  approvedRole: varchar("approved_role", { length: 255 }),
  specialization: text("specialization"),

  
  idType:       varchar("id_type", { length: 60 }),       
  idDocument:   text("id_document"),                        
  idFilename:   varchar("id_filename", { length: 255 }),    
  idMimeType:   varchar("id_mime_type", { length: 60 }),    
  idUploadedAt: timestamp("id_uploaded_at"),
  kycStatus:    varchar("kyc_status", { length: 30 }),
  kycRejectionReason: text("kyc_rejection_reason"),

  passportPicture: text("passport_picture"),
  passportUrl:     text("passport_url"),
  avatarUrl:       text("avatar_url"),
  photo:           text("photo"),

  // Personal referral code for /apply?ref=CODE (migration 0015). Given to the
  // roles in REFERRAL_ROLES; never changed once set. See utils/referralCode.ts.
  referralCode: varchar("referral_code", { length: 64 }),

  createdAt: timestamp("created_at").notNull().defaultNow(),
  updatedAt: timestamp("updated_at").notNull().defaultNow(),
}, (table) => ({
  referralCodeUnique: uniqueIndex("users_referral_code_unique").on(table.referralCode),
}));

export const cohorts = pgTable("cohorts", {
  id:          uuid("id").primaryKey().defaultRandom(),
  name:        varchar("name", { length: 255 }).notNull(),
  description: text("description"),
  state:       varchar("state", { length: 100 }),
  startDate:   timestamp("start_date"),
  endDate:     timestamp("end_date"),
  status:      varchar("status", { length: 50 }).notNull().default("open"), // 'open' | 'closed' | 'archived'
  isActive:    boolean("is_active").notNull().default(true),
  createdAt:   timestamp("created_at").notNull().defaultNow(),
  updatedAt:   timestamp("updated_at").notNull().defaultNow(),
});

export const cohortMembers = pgTable("cohort_members", {
  id:         uuid("id").primaryKey().defaultRandom(),
  userId:     uuid("user_id").notNull().references(() => users.id, { onDelete: "cascade" }),
  cohortId:   uuid("cohort_id").notNull().references(() => cohorts.id, { onDelete: "cascade" }),
  enrolledAt: timestamp("enrolled_at").notNull().defaultNow(),
}, (table) => ({
  userCohortUnique: uniqueIndex("idx_cohort_members_user_cohort").on(table.userId, table.cohortId),
}));

// Cohort releases (migration 0016, routes/cohortReview.ts): an admin lets a
// member of a closed cohort who took no part be interviewed for a later one.
// The release ends their membership of that cohort (the cohort_members row is
// removed so the portal stops showing it; its enrolment date is kept here) and
// the cohort rules stop counting that cohort against them. Never deleted.
export const cohortReleases = pgTable("cohort_releases", {
  id: uuid("id").primaryKey().defaultRandom(),
  userId: uuid("user_id").notNull(),
  fromCohortId: uuid("from_cohort_id").notNull(),
  reason: text("reason").notNull(),
  membershipEnrolledAt: timestamp("membership_enrolled_at"),
  releasedById: varchar("released_by_id", { length: 100 }),
  releasedByEmail: varchar("released_by_email", { length: 255 }),
  // What happened to their application (applications-service): reset |
  // already_open | no_application | failed. Updated when retried.
  applicationResult: varchar("application_result", { length: 30 }),
  applicationId: uuid("application_id"),
  applicationCheckedAt: timestamp("application_checked_at"),
  createdAt: timestamp("created_at").notNull().defaultNow(),
}, (table) => ({
  userCohortUnique: uniqueIndex("idx_cohort_releases_user_cohort").on(table.userId, table.fromCohortId),
}));

export const groups = pgTable("groups", {
  id: uuid("id").primaryKey().defaultRandom(),

  cohortId: uuid("cohort_id")
    .notNull()
    .references(() => cohorts.id, { onDelete: "cascade" }),

  name: varchar("name", { length: 255 }).notNull(),
  description: text("description"),
  practicalDay: varchar("practical_day", { length: 255 }),

  // Physical training location (a site id from config/practical-sites.json,
  // the same ids as users.physical_site_id). Null = not tied to a location yet.
  siteId: varchar("site_id", { length: 100 }),

  // Places per group: regular trainee places (with per-track limits, see
  // services/groupAllocation.ts) plus flexible proxy places for overflow.
  traineeCapacity: integer("trainee_capacity").notNull().default(50),
  proxyCapacity: integer("proxy_capacity").notNull().default(2),

  isActive: boolean("is_active").notNull().default(true),

  createdAt: timestamp("created_at").notNull().defaultNow(),
  updatedAt: timestamp("updated_at").notNull().defaultNow(),
});

export const groupMembers = pgTable("group_members", {
  id: uuid("id").primaryKey().defaultRandom(),

  groupId: uuid("group_id")
    .notNull()
    .references(() => groups.id, { onDelete: "cascade" }),

  userId: uuid("user_id")
    .notNull()
    .references(() => users.id, { onDelete: "cascade" }),

  // 'trainee' (one of the group's regular places) or 'proxy' (overflow place)
  slotType: varchar("slot_type", { length: 20 }).notNull().default("trainee"),

  joinedAt: timestamp("joined_at").notNull().defaultNow(),
});

export const groupTrainers = pgTable("group_trainers", {
  id: uuid("id").primaryKey().defaultRandom(),

  groupId: uuid("group_id")
    .notNull()
    .references(() => groups.id, { onDelete: "cascade" }),

  trainerId: uuid("trainer_id")
    .notNull()
    .references(() => users.id, { onDelete: "cascade" }),

  assignedDay: varchar("assigned_day", { length: 100 }),

  assignedAt: timestamp("assigned_at").notNull().defaultNow(),
});
// ─────────────────────────────────────────────
// TRAINER SUPPORT TICKETS
// A trainee (or any LMS user) raises a ticket about a trainer; admins and
// sub-admins triage it. Every reply, internal note and status change is a row
// in trainer_ticket_messages, so the ticket keeps a full audit trail.
// The trainer named in a ticket never sees it.
// ─────────────────────────────────────────────
export const trainerTickets = pgTable("trainer_tickets", {
  id: uuid("id").primaryKey().defaultRandom(),
  code: varchar("code", { length: 20 }).notNull().unique(), // e.g. TKT-7Q4M2X

  reporterId: uuid("reporter_id").notNull(),
  reporterName: varchar("reporter_name", { length: 255 }).notNull(),
  reporterEmail: varchar("reporter_email", { length: 255 }).notNull(),
  reporterPhone: varchar("reporter_phone", { length: 30 }),
  cohortId: uuid("cohort_id"),
  groupId: uuid("group_id"),
  groupName: varchar("group_name", { length: 255 }),
  physicalSiteId: varchar("physical_site_id", { length: 100 }),

  trainerId: uuid("trainer_id"), // null when the trainer is not in the trainee's groups
  trainerName: varchar("trainer_name", { length: 255 }).notNull(),

  category: varchar("category", { length: 50 }).notNull(),
  priority: varchar("priority", { length: 20 }).notNull().default("medium"), // low | medium | high | urgent
  subject: varchar("subject", { length: 200 }).notNull(),
  description: text("description").notNull(),
  incidentDate: varchar("incident_date", { length: 20 }),
  attachmentUrl: text("attachment_url"),
  attachmentName: varchar("attachment_name", { length: 255 }),

  // open | in_progress | awaiting_reporter | resolved | closed
  status: varchar("status", { length: 30 }).notNull().default("open"),
  assignedToId: uuid("assigned_to_id"),
  assignedToName: varchar("assigned_to_name", { length: 255 }),

  firstResponseAt: timestamp("first_response_at"),
  resolvedAt: timestamp("resolved_at"),
  closedAt: timestamp("closed_at"),
  satisfactionRating: integer("satisfaction_rating"), // 1–5, given by the reporter after resolution
  satisfactionComment: text("satisfaction_comment"),

  createdAt: timestamp("created_at").notNull().defaultNow(),
  updatedAt: timestamp("updated_at").notNull().defaultNow(),
});

export const trainerTicketMessages = pgTable("trainer_ticket_messages", {
  id: uuid("id").primaryKey().defaultRandom(),
  ticketId: uuid("ticket_id")
    .notNull()
    .references(() => trainerTickets.id, { onDelete: "cascade" }),
  authorId: uuid("author_id").notNull(),
  authorName: varchar("author_name", { length: 255 }).notNull(),
  authorRole: varchar("author_role", { length: 50 }).notNull(),
  // reply (visible to reporter) | internal_note (staff only) | event (status/assignment change)
  kind: varchar("kind", { length: 20 }).notNull().default("reply"),
  body: text("body").notNull(),
  createdAt: timestamp("created_at").notNull().defaultNow(),
});

// ─── Support Live Chat ──────────────────────────────────────────────────────
export const supportChatThreads = pgTable("support_chat_threads", {
  id: varchar("id", { length: 128 }).primaryKey(),
  visitorName: varchar("visitor_name", { length: 255 }).notNull(),
  visitorEmail: varchar("visitor_email", { length: 255 }).notNull(),
  visitorPhone: varchar("visitor_phone", { length: 50 }),
  status: varchar("status", { length: 30 }).notNull().default("open"),
  lastMessage: text("last_message"),
  unreadCount: integer("unread_count").notNull().default(0),
  agentTakenOver: boolean("agent_taken_over").notNull().default(false),
  createdAt: timestamp("created_at").notNull().defaultNow(),
  updatedAt: timestamp("updated_at").notNull().defaultNow(),
});

export const supportChatMessages = pgTable("support_chat_messages", {
  id: varchar("id", { length: 128 }).primaryKey(),
  sessionId: varchar("session_id", { length: 128 })
    .notNull()
    .references(() => supportChatThreads.id, { onDelete: "cascade" }),
  sender: varchar("sender", { length: 30 }).notNull(),
  senderName: varchar("sender_name", { length: 255 }).notNull(),
  text: text("text").notNull(),
  isRead: boolean("is_read").notNull().default(false),
  quickReplies: jsonb("quick_replies"),
  actionLink: jsonb("action_link"),
  createdAt: timestamp("created_at").notNull().defaultNow(),
});

// Closing ceremony registrations (14 December 2026). Cohort 1 members are
// verified by picking their name from the Cohort 1 list AND giving the phone
// number on their record; they are never eligible for Cohort 2. One
// registration per phone number, and one per Cohort 1 member.
export const closingCeremonyRegistrations = pgTable(
  "closing_ceremony_registrations",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    reference: varchar("reference", { length: 20 }).notNull().unique(),
    fullName: varchar("full_name", { length: 150 }).notNull(),
    // Last 10 digits of the Nigerian number (e.g. 8031234567)
    phone: varchar("phone", { length: 20 }).notNull(),
    isCohort1Member: boolean("is_cohort1_member").notNull(),
    memberUserId: uuid("member_user_id"),
    verified: boolean("verified").notNull().default(false),
    // null when not eligible (Cohort 1 members)
    willingCohort2: boolean("willing_cohort2"),
    // e.g. answered "No" but the phone belongs to a Cohort 1 member
    flag: text("flag"),
    consentAt: timestamp("consent_at").notNull(),
    createdAt: timestamp("created_at").notNull().defaultNow(),
  },
  (table) => ({
    phoneUnique: uniqueIndex("idx_ccr_phone").on(table.phone),
  })
);
