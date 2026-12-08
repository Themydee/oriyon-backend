import {
  pgTable,
  uuid,
  integer,
  varchar,
  text,
  timestamp,
  boolean,
  index,
  bigint,
  uniqueIndex,
} from "drizzle-orm/pg-core";

// ─────────────────────────────────────────────
// auth_users
// Core credentials table.
// passwordHash is nullable — new users have no
// password until they complete set-password flow.
// ─────────────────────────────────────────────
export const authUsers = pgTable("auth_users", {
  id: uuid("id").primaryKey().defaultRandom(),
  email: varchar("email", { length: 255 }).notNull().unique(),
  passwordHash: text("password_hash"),                          // nullable until set-password
  role: varchar("role", { length: 20 }).notNull().default("trainee"), // trainee | trainer | lead_trainer | coordinator | admin
  assignedState: varchar("assigned_state", { length: 100 }),
  assignedLga: varchar("assigned_lga", { length: 100 }),
  assignedZone: varchar("assigned_zone", { length: 150 }),
  isCooperativeOnly: boolean("is_cooperative_only").notNull().default(false),
  isActive: boolean("is_active").notNull().default(false),      // false until set-password completes
  blacklistReason: text("blacklist_reason"),
  // Set when the person's application is revoked (user.deactivated). A revoked
  // account cannot get setup links or redeem one until it is approved again.
  revokedAt: timestamp("revoked_at"),
  // 2FA (utils/mfa.ts). Secret encrypted with MFA_ENCRYPTION_KEY; null = not set up.
  mfaSecretEnc: text("mfa_secret_enc"),
  mfaEnabledAt: timestamp("mfa_enabled_at"),
  // Last accepted code's time step, so a code can't be used twice.
  mfaLastStep: bigint("mfa_last_step", { mode: "number" }),
  lastLoginAt: timestamp("last_login_at"),
  createdAt: timestamp("created_at").notNull().defaultNow(),
  updatedAt: timestamp("updated_at").notNull().defaultNow(),
});

// ─────────────────────────────────────────────
// refresh_tokens
// Stores active refresh tokens per user.
// Deleted on logout, password change, or reset.
// ─────────────────────────────────────────────
export const refreshTokens = pgTable("refresh_tokens", {
  id: uuid("id").primaryKey().defaultRandom(),
  userId: uuid("user_id")
    .notNull()
    .references(() => authUsers.id, { onDelete: "cascade" }),
  token: text("token").notNull().unique(),
  expiresAt: timestamp("expires_at").notNull(),
  // True when the sign-in that created this session passed 2FA. Refreshed
  // access tokens carry it on; the gateway refuses 2FA roles without it.
  mfa: boolean("mfa").notNull().default(false),
  createdAt: timestamp("created_at").notNull().defaultNow(),
});

// ─────────────────────────────────────────────
// setup_tokens
// Dual-purpose table:
//   1. First-time password setup   (triggered by user.created event)
//   2. Forgot-password reset links (triggered by POST /auth/forgot-password)
//
// A token is single-use and expires.
// The `used` flag prevents replay attacks.
// ─────────────────────────────────────────────
export const setupTokens = pgTable("setup_tokens", {
  id: uuid("id").primaryKey().defaultRandom(),
  userId: uuid("user_id")
    .notNull()
    .references(() => authUsers.id, { onDelete: "cascade" }),
  token: text("token").notNull().unique(),
  expiresAt: timestamp("expires_at").notNull(),
  used: boolean("used").notNull().default(false),
  createdAt: timestamp("created_at").notNull().defaultNow(),
});

// ─────────────────────────────────────────────
// login_events
// One row per login / set-password / reset-password
// attempt, successful or not. Read by the monitoring
// report (GET /auth/admin/login-activity).
// Rows older than LOGIN_EVENTS_RETENTION_DAYS are pruned.
// ─────────────────────────────────────────────
export const loginEvents = pgTable(
  "login_events",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    event: varchar("event", { length: 30 }).notNull(),           // login | set_password | reset_password
    success: boolean("success").notNull(),
    reason: varchar("reason", { length: 50 }).notNull(),          // ok | unknown_email | wrong_password | ...
    email: varchar("email", { length: 255 }),
    userId: uuid("user_id"),
    role: varchar("role", { length: 50 }),
    ip: varchar("ip", { length: 64 }),
    userAgent: text("user_agent"),
    createdAt: timestamp("created_at").notNull().defaultNow(),
  },
  (table) => ({
    createdAtIdx: index("login_events_created_at_idx").on(table.createdAt),
  }),
);

// ─────────────────────────────────────────────
// login_attempt_counters
// Per-email login attempt counter in a fixed 15-minute window. Updated with a
// single atomic upsert per attempt, so concurrent guesses cannot all slip
// under the limit. Cleared on a successful login.
// ─────────────────────────────────────────────
export const loginAttemptCounters = pgTable("login_attempt_counters", {
  email: varchar("email", { length: 255 }).primaryKey(),
  attempts: integer("attempts").notNull(),
  windowStart: timestamp("window_start").notNull(),
});

// ─────────────────────────────────────────────
// mfa_challenges
// The step between a correct password and a full session. The token is
// random, stored hashed (utils/tokens.ts), single-use, short-lived, and allows
// a few code attempts. It is not a JWT, so the gateway never accepts it as a
// session. purpose: "verify" (enter a code) or "setup" (first-time 2FA setup;
// pending_secret_enc holds the secret being set up).
// ─────────────────────────────────────────────
export const mfaChallenges = pgTable(
  "mfa_challenges",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    userId: uuid("user_id")
      .notNull()
      .references(() => authUsers.id, { onDelete: "cascade" }),
    token: text("token").notNull().unique(),
    purpose: varchar("purpose", { length: 10 }).notNull(),
    event: varchar("event", { length: 20 }).notNull(), // login | set_password
    pendingSecretEnc: text("pending_secret_enc"),
    attempts: integer("attempts").notNull().default(0),
    expiresAt: timestamp("expires_at").notNull(),
    usedAt: timestamp("used_at"),
    createdAt: timestamp("created_at").notNull().defaultNow(),
  },
  (table) => ({
    userIdx: index("mfa_challenges_user_idx").on(table.userId),
    expiresAtIdx: index("mfa_challenges_expires_at_idx").on(table.expiresAt),
  }),
);

// ─────────────────────────────────────────────
// mfa_recovery_codes
// One-time backup codes, stored hashed. Replaced when 2FA is set up again.
// ─────────────────────────────────────────────
export const mfaRecoveryCodes = pgTable(
  "mfa_recovery_codes",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    userId: uuid("user_id")
      .notNull()
      .references(() => authUsers.id, { onDelete: "cascade" }),
    codeHash: text("code_hash").notNull(),
    usedAt: timestamp("used_at"),
    createdAt: timestamp("created_at").notNull().defaultNow(),
  },
  (table) => ({
    userCodeIdx: uniqueIndex("mfa_recovery_codes_user_code_idx").on(table.userId, table.codeHash),
  }),
);
