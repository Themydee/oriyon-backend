import "dotenv/config";
import express from "express";
import cors from "cors";
import cookieParser from "cookie-parser";
import helmet from "helmet";
import morgan from "morgan";
import { drizzle } from "drizzle-orm/postgres-js";
import postgres from "postgres";
import { connectRabbitMQ, subscribeToEvent } from "./rabbitmq";
import authRouter from "./routes/auth";
import mfaRouter from "./routes/mfa";
import staffActivityRouter from "./routes/staffActivity";
import lastSignInsRouter from "./routes/lastSignIns";
import { handleUserCreated } from "./listeners/userCreated.listener";
import { handleUserDeactivated } from "./listeners/userDeactivated.listener";
import { handleUserUpdated } from "./listeners/userUpdated.listener";
import { requireInternalSecret } from "./middleware/internalAuth";
import { registerHealthCheck, installCrashHandlers } from "./health";

const app = express();
const PORT = Number(process.env.PORT) || 3001;
// Set HOST=127.0.0.1 on a single server (EC2/PM2) so only the gateway can reach this port.
const HOST = process.env.HOST || "0.0.0.0";

// ─────────────────────────────────────────────
// DATABASE
// ─────────────────────────────────────────────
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

queryClient`
  DO $$
  BEGIN
    IF EXISTS (SELECT 1 FROM pg_type WHERE typname = 'role') THEN
      BEGIN
        ALTER TYPE role ADD VALUE IF NOT EXISTS 'sub_admin';
      EXCEPTION WHEN OTHERS THEN NULL;
      END;
      BEGIN
        ALTER TYPE role ADD VALUE IF NOT EXISTS 'cooperative';
      EXCEPTION WHEN OTHERS THEN NULL;
      END;
      BEGIN
        ALTER TYPE role ADD VALUE IF NOT EXISTS 'state_coordinator';
      EXCEPTION WHEN OTHERS THEN NULL;
      END;
      BEGIN
        ALTER TYPE role ADD VALUE IF NOT EXISTS 'zonal_coordinator';
      EXCEPTION WHEN OTHERS THEN NULL;
      END;
      BEGIN
        ALTER TYPE role ADD VALUE IF NOT EXISTS 'lga_coordinator';
      EXCEPTION WHEN OTHERS THEN NULL;
      END;
    END IF;

    BEGIN
      ALTER TABLE auth_users ALTER COLUMN role TYPE varchar(50) USING role::text;
    EXCEPTION WHEN OTHERS THEN NULL;
    END;
  END $$;
`.catch((err: any) =>
  console.error("[auth-service] Role migration warning:", err)
);

// ─────────────────────────────────────────────
// MIDDLEWARE
// ─────────────────────────────────────────────
app.use(helmet());
app.use(cors());
app.use(morgan("dev"));
app.use(express.json());
// Reads the website's refresh cookie (oriyon_rt) on /auth/refresh and /auth/logout.
app.use(cookieParser());

// ─────────────────────────────────────────────
// ROUTES
// ─────────────────────────────────────────────
installCrashHandlers("auth-service");
registerHealthCheck(app, "auth-service", queryClient);

app.use(requireInternalSecret("auth-service"));

app.use("/auth", authRouter);
app.use("/api/auth", authRouter);
app.use("/auth", mfaRouter);
app.use("/api/auth", mfaRouter);
// Staff sign-in activity (admin only, read-only)
app.use("/auth", staffActivityRouter);
app.use("/api/auth", staffActivityRouter);
// Last sign-in times for other services (internal, admin only, read-only)
app.use("/auth", lastSignInsRouter);
app.use("/api/auth", lastSignInsRouter);

// ─────────────────────────────────────────────
// START
// ─────────────────────────────────────────────
// 2FA columns and tables (same as migration 0008_mfa). Sign-in reads these
// columns, so they are made sure of before the service accepts requests, in
// case the migration has not been run yet. Every statement is IF NOT EXISTS.
async function ensureMfaSchema() {
  await queryClient.unsafe(`
    ALTER TABLE auth_users ADD COLUMN IF NOT EXISTS mfa_secret_enc TEXT;
    ALTER TABLE auth_users ADD COLUMN IF NOT EXISTS mfa_enabled_at TIMESTAMP;
    ALTER TABLE auth_users ADD COLUMN IF NOT EXISTS mfa_last_step BIGINT;
    ALTER TABLE refresh_tokens ADD COLUMN IF NOT EXISTS mfa BOOLEAN NOT NULL DEFAULT false;
    CREATE TABLE IF NOT EXISTS mfa_challenges (
      id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      user_id UUID NOT NULL REFERENCES auth_users(id) ON DELETE CASCADE,
      token TEXT NOT NULL UNIQUE,
      purpose VARCHAR(10) NOT NULL,
      event VARCHAR(20) NOT NULL,
      pending_secret_enc TEXT,
      attempts INTEGER NOT NULL DEFAULT 0,
      expires_at TIMESTAMP NOT NULL,
      used_at TIMESTAMP,
      created_at TIMESTAMP NOT NULL DEFAULT now()
    );
    CREATE INDEX IF NOT EXISTS mfa_challenges_user_idx ON mfa_challenges (user_id);
    CREATE INDEX IF NOT EXISTS mfa_challenges_expires_at_idx ON mfa_challenges (expires_at);
    CREATE TABLE IF NOT EXISTS mfa_recovery_codes (
      id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      user_id UUID NOT NULL REFERENCES auth_users(id) ON DELETE CASCADE,
      code_hash TEXT NOT NULL,
      used_at TIMESTAMP,
      created_at TIMESTAMP NOT NULL DEFAULT now()
    );
    CREATE UNIQUE INDEX IF NOT EXISTS mfa_recovery_codes_user_code_idx ON mfa_recovery_codes (user_id, code_hash);
  `);
}

async function bootstrap() {
  try {
    await ensureMfaSchema();
  } catch (err) {
    console.error("[auth-service] 2FA schema check failed (run migration 0008_mfa):", err);
  }

  app.listen(PORT, HOST, () => {
    console.log(`[auth-service] Running on ${HOST}:${PORT}`);

    if (process.env.RABBITMQ_URL) {
      connectRabbitMQ(process.env.RABBITMQ_URL)
        .then(async () => {
          // Register RabbitMQ listeners
          await subscribeToEvent("user.created", handleUserCreated);
          await subscribeToEvent("user.deactivated", handleUserDeactivated);
          await subscribeToEvent("user.updated", handleUserUpdated);
        })
        .catch((err) => console.error("[auth-service] RabbitMQ connection error:", err));
    }
  });

  // Prune old login_events rows used by the monitoring report
  const retentionDays = Number(process.env.LOGIN_EVENTS_RETENTION_DAYS) || 90;
  const pruneLoginEvents = () =>
    queryClient`DELETE FROM login_events WHERE created_at < now() - make_interval(days => ${retentionDays})`
      .catch((err: any) => console.warn("[auth-service] login_events prune warning:", err));
  const pruneLoginCounters = () =>
    queryClient`DELETE FROM login_attempt_counters WHERE window_start < now() - interval '1 day'`
      .catch((err: any) => console.warn("[auth-service] login_attempt_counters prune warning:", err));
  const pruneMfaChallenges = () =>
    queryClient`DELETE FROM mfa_challenges WHERE expires_at < now() - interval '1 day'`
      .catch((err: any) => console.warn("[auth-service] mfa_challenges prune warning:", err));
  pruneLoginEvents();
  pruneLoginCounters();
  pruneMfaChallenges();
  setInterval(() => {
    pruneLoginEvents();
    pruneLoginCounters();
    pruneMfaChallenges();
  }, 24 * 60 * 60 * 1000).unref();
}

bootstrap().catch(console.error);