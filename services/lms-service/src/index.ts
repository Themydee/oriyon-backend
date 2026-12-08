import "dotenv/config";
import express from "express";
import cors from "cors";
import helmet from "helmet";
import morgan from "morgan";
import { drizzle } from "drizzle-orm/postgres-js";
import postgres from "postgres";
import { connectRabbitMQ, consumeEvent } from "./rabbitmq";
import {
  weeksRouter,
  lessonsRouter,
  progressRouter,
  sessionsRouter,
  quizzesRouter,
  examsRouter,
  week12Router,
  tutorialsRouter,
  practicalRouter,
  appealsRouter,
  readingsRouter,
  trainerReportsRouter,
  sweepTimedOutExamSessions,
  repairUnscoredTimedOutSessions,
} from "./routes/lms";
import { masterCurriculumRouter } from "./routes/masterCurriculum";
import { getCohortLessons } from "./services/cohortLessons";
import statsRouter from "./routes/stats";
import communityRouter from "./routes/community";
import { progress } from "./db/schema";
import { requireInternalSecret } from "./middleware/internalAuth";
import { registerHealthCheck, installCrashHandlers } from "./health";

const app = express();
const PORT = Number(process.env.PORT) || 3003;
// Set HOST=127.0.0.1 on a single server (EC2/PM2) so only the gateway can reach this port.
const HOST = process.env.HOST || "0.0.0.0";

export const queryClient = postgres(process.env.DATABASE_URL!, {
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
app.use(express.json({ limit: "25mb" }));
app.use(express.urlencoded({ extended: true, limit: "25mb" }));

installCrashHandlers("lms-service");
registerHealthCheck(app, "lms-service", queryClient);

app.use(requireInternalSecret("lms-service"));

app.use("/lms/weeks", weeksRouter);
app.use("/lms/lessons", lessonsRouter);
app.use("/lms/progress", progressRouter);
app.use("/lms/sessions", sessionsRouter);
app.use("/lms/stats", statsRouter);
app.use("/lms/quizzes", quizzesRouter);
app.use("/lms/exams", examsRouter);
app.use("/lms/week12", week12Router);
app.use("/lms/tutorials", tutorialsRouter);
app.use("/lms/practical", practicalRouter);
app.use("/lms/appeals", appealsRouter);
app.use("/lms/readings", readingsRouter);
app.use("/lms/trainer-reports", trainerReportsRouter);
app.use("/lms/curriculum", masterCurriculumRouter);
app.use("/lms/community", communityRouter);
app.use("/api/lms/quizzes", quizzesRouter);
app.use("/api/lms/exams", examsRouter);
app.use("/api/lms/week12", week12Router);
app.use("/api/lms/weeks", weeksRouter);    
app.use("/api/lms/lessons", lessonsRouter); 
app.use("/api/lms/progress", progressRouter); 
app.use("/api/lms/sessions", sessionsRouter); 
app.use("/api/lms/stats", statsRouter);    
app.use("/api/lms/tutorials", tutorialsRouter);    
app.use("/api/lms/practical", practicalRouter);    
app.use("/api/lms/appeals", appealsRouter);
app.use("/api/lms/readings", readingsRouter);
app.use("/api/lms/trainer-reports", trainerReportsRouter);
app.use("/api/lms/curriculum", masterCurriculumRouter);
app.use("/api/lms/community", communityRouter);    

async function setupConsumers() {
  // When a user is enrolled → batch seed empty progress records for all published lessons in that cohort
  await consumeEvent(
    "user.enrolled",
    "lms-service.user.enrolled",
    async (payload) => {
      const { userId, cohortId } = payload as any;
      if (!userId || !cohortId) return;

      // Retried in place for brief outages (safe: existing rows are never
      // duplicated). If it still fails, the error is re-thrown so RabbitMQ
      // moves the message to lms-service.user.enrolled.dlq instead of it
      // being lost. Recover with audit/cohort_lesson_setup.sh.
      const RETRY_DELAYS_MS = [2000, 5000];
      for (let attempt = 1; ; attempt++) {
        try {
          // The weeks the cohort owns PLUS its attached curriculum revision —
          // newer cohorts (e.g. Cohort 2) own no weeks, so looking only at
          // weeks.cohort_id gave their members an empty checklist.
          const cohortLessons = await getCohortLessons(cohortId);

          if (cohortLessons.length > 0) {
            const progressRows = cohortLessons.map((l) => ({
              userId,
              lessonId: l.lessonId,
              weekId: l.weekId,
              cohortId,
              curriculumRevisionId: l.curriculumRevisionId,
              completed: false,
            }));

            await db.insert(progress).values(progressRows).onConflictDoNothing();
          }

          console.log(`[lms-service] Batch seeded ${cohortLessons.length} progress records for user ${userId} in cohort ${cohortId}`);
          return;
        } catch (err) {
          const delay = RETRY_DELAYS_MS[attempt - 1];
          if (delay === undefined) {
            console.error(
              `[lms-service] Seeding progress for user ${userId} in cohort ${cohortId} failed after ${attempt} attempts — sending to dead-letter queue:`,
              err
            );
            throw err;
          }
          console.warn(`[lms-service] Seeding progress for user ${userId} failed (attempt ${attempt}), retrying in ${delay / 1000}s:`, err);
          await new Promise((resolve) => setTimeout(resolve, delay));
        }
      }
    }
  );
}

async function ensureDbColumns() {
  const individualStatements = [
    "ALTER TABLE lessons ADD COLUMN IF NOT EXISTS audio_url text;",
    "ALTER TABLE week12_checkins ALTER COLUMN code_id DROP NOT NULL;",
    "ALTER TABLE week12_checkins ADD COLUMN IF NOT EXISTS verified_by UUID;",
    "ALTER TABLE week12_checkins ADD COLUMN IF NOT EXISTS group_id VARCHAR(128);",
    `CREATE TABLE IF NOT EXISTS practical_checkins (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      user_id uuid NOT NULL,
      cohort_id uuid NOT NULL,
      group_id varchar(128),
      week_number integer NOT NULL,
      code_submitted varchar(128) NOT NULL,
      verified_by uuid,
      checked_in_at timestamp NOT NULL DEFAULT now()
    );`,
    `CREATE TABLE IF NOT EXISTS practical_codes (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      user_id varchar(128) NOT NULL,
      cohort_id varchar(128) NOT NULL,
      group_id varchar(128),
      week_number integer NOT NULL,
      code varchar(128) NOT NULL UNIQUE,
      created_at timestamp NOT NULL DEFAULT now(),
      updated_at timestamp NOT NULL DEFAULT now()
    );`,
    `CREATE TABLE IF NOT EXISTS appeals (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      user_id uuid NOT NULL,
      user_name varchar(255) NOT NULL,
      user_email varchar(255) NOT NULL,
      cohort_id uuid,
      appeal_type varchar(50) NOT NULL,
      session_id uuid,
      score integer,
      days_attended integer,
      reason text NOT NULL,
      status varchar(20) NOT NULL DEFAULT 'pending',
      admin_notes text,
      reviewed_by varchar(255),
      reviewed_at timestamp,
      created_at timestamp NOT NULL DEFAULT now(),
      updated_at timestamp NOT NULL DEFAULT now()
    );`,
    "CREATE UNIQUE INDEX IF NOT EXISTS idx_practical_checkins_cohort_user_week ON practical_checkins (cohort_id, user_id, week_number);",
    "CREATE UNIQUE INDEX IF NOT EXISTS idx_practical_codes_cohort_user_week ON practical_codes (cohort_id, user_id, week_number);",
    "CREATE INDEX IF NOT EXISTS idx_practical_codes_code ON practical_codes (code);",
    "CREATE UNIQUE INDEX IF NOT EXISTS idx_week12_checkins_cohort_user_day ON week12_checkins (cohort_id, user_id, day);",
    "CREATE INDEX IF NOT EXISTS idx_appeals_user_id ON appeals (user_id);",
    "CREATE INDEX IF NOT EXISTS idx_appeals_status ON appeals (status);",
    "CREATE UNIQUE INDEX IF NOT EXISTS idx_progress_user_lesson ON progress (user_id, lesson_id);",
    // T11: exam proctoring grace periods (utils/examProctoring.ts)
    "ALTER TABLE exam_violations ADD COLUMN IF NOT EXISTS duration_ms integer;",
    "ALTER TABLE exam_violations ADD COLUMN IF NOT EXISTS counted boolean NOT NULL DEFAULT true;",
  ];

  for (const stmt of individualStatements) {
    try {
      await queryClient.unsafe(stmt);
    } catch (err: any) {
      console.warn(`[lms-service] Auto-migration notice:`, err?.message || err);
    }
  }

  try {
    await queryClient.unsafe(`
      CREATE TABLE IF NOT EXISTS community_questions (
        id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
        title text NOT NULL,
        content text NOT NULL,
        author_id uuid NOT NULL,
        author_name varchar(255) NOT NULL,
        author_role varchar(50) NOT NULL DEFAULT 'trainee',
        author_avatar text,
        channel_id varchar(100) NOT NULL DEFAULT 'general',
        channel_name varchar(255) NOT NULL DEFAULT 'General Discussion',
        tags jsonb DEFAULT '[]'::jsonb,
        upvotes integer NOT NULL DEFAULT 0,
        upvoted_by jsonb DEFAULT '[]'::jsonb,
        is_solved boolean NOT NULL DEFAULT false,
        solved_answer_id uuid,
        created_at timestamp NOT NULL DEFAULT now(),
        updated_at timestamp NOT NULL DEFAULT now()
      );

      CREATE TABLE IF NOT EXISTS community_answers (
        id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
        question_id uuid NOT NULL REFERENCES community_questions(id) ON DELETE CASCADE,
        content text NOT NULL,
        author_id uuid NOT NULL,
        author_name varchar(255) NOT NULL,
        author_role varchar(50) NOT NULL DEFAULT 'trainee',
        author_avatar text,
        is_verified boolean NOT NULL DEFAULT false,
        upvotes integer NOT NULL DEFAULT 0,
        upvoted_by jsonb DEFAULT '[]'::jsonb,
        created_at timestamp NOT NULL DEFAULT now(),
        updated_at timestamp NOT NULL DEFAULT now()
      );

      CREATE TABLE IF NOT EXISTS community_replies (
        id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
        answer_id uuid NOT NULL REFERENCES community_answers(id) ON DELETE CASCADE,
        content text NOT NULL,
        author_id uuid NOT NULL,
        author_name varchar(255) NOT NULL,
        author_role varchar(50) NOT NULL DEFAULT 'trainee',
        author_avatar text,
        created_at timestamp NOT NULL DEFAULT now()
      );

      CREATE TABLE IF NOT EXISTS community_chat_messages (
        id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
        channel_id varchar(100) NOT NULL DEFAULT 'general',
        text text NOT NULL,
        author_id uuid NOT NULL,
        author_name varchar(255) NOT NULL,
        author_role varchar(50) NOT NULL DEFAULT 'trainee',
        author_avatar text,
        is_pinned boolean DEFAULT false,
        created_at timestamp NOT NULL DEFAULT now()
      );

      CREATE TABLE IF NOT EXISTS readings (
        id varchar(128) PRIMARY KEY,
        recommended_week integer NOT NULL,
        title varchar(255) NOT NULL,
        subtitle text,
        category varchar(100) NOT NULL DEFAULT 'Livestock Management',
        author varchar(255) NOT NULL,
        read_time varchar(50) NOT NULL DEFAULT '10 min read',
        type varchar(50) NOT NULL DEFAULT 'Article',
        chapter_reference text,
        cover_image text,
        summary text NOT NULL,
        content text NOT NULL,
        download_url text,
        external_url text,
        featured boolean DEFAULT false,
        published_at timestamp NOT NULL DEFAULT now(),
        created_at timestamp NOT NULL DEFAULT now(),
        updated_at timestamp NOT NULL DEFAULT now()
      );
      CREATE INDEX IF NOT EXISTS idx_readings_recommended_week ON readings (recommended_week);

      DO $$ BEGIN
        CREATE TYPE "report_status" AS ENUM('draft', 'submitted');
      EXCEPTION
        WHEN duplicate_object THEN null;
      END $$;

      CREATE TABLE IF NOT EXISTS trainer_lesson_reports (
        id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
        trainer_id uuid NOT NULL,
        trainer_name varchar(255),
        trainer_email varchar(255),
        cohort_id uuid NOT NULL,
        cohort_name varchar(255),
        group_id varchar(128),
        group_name varchar(255),
        session_id uuid,
        lesson_id uuid,
        week_number integer,
        session_title varchar(255) NOT NULL,
        date_conducted timestamp NOT NULL,
        topics_covered text NOT NULL,
        activities text NOT NULL,
        trainees_present integer NOT NULL DEFAULT 0,
        learning_outcomes text NOT NULL,
        challenges text,
        comments text,
        attachment_url text,
        attachment_name varchar(255),
        status varchar(30) NOT NULL DEFAULT 'draft',
        is_delivered boolean NOT NULL DEFAULT false,
        delivered_at timestamp,
        submitted_at timestamp,
        created_at timestamp NOT NULL DEFAULT now(),
        updated_at timestamp NOT NULL DEFAULT now()
      );
      CREATE INDEX IF NOT EXISTS idx_trainer_reports_trainer ON trainer_lesson_reports (trainer_id);
      CREATE INDEX IF NOT EXISTS idx_trainer_reports_cohort ON trainer_lesson_reports (cohort_id);
      CREATE INDEX IF NOT EXISTS idx_trainer_reports_group ON trainer_lesson_reports (group_id);
      CREATE INDEX IF NOT EXISTS idx_trainer_reports_status ON trainer_lesson_reports (status);
      ALTER TABLE trainer_lesson_reports ADD COLUMN IF NOT EXISTS session_type varchar(64) NOT NULL DEFAULT 'practical';
      ALTER TABLE trainer_lesson_reports ADD COLUMN IF NOT EXISTS session_start_time varchar(32);
      ALTER TABLE trainer_lesson_reports ADD COLUMN IF NOT EXISTS session_end_time varchar(32);
      ALTER TABLE trainer_lesson_reports ADD COLUMN IF NOT EXISTS location varchar(255);
      ALTER TABLE trainer_lesson_reports ADD COLUMN IF NOT EXISTS expected_trainees integer NOT NULL DEFAULT 0;
      ALTER TABLE trainer_lesson_reports ADD COLUMN IF NOT EXISTS absent_trainees integer NOT NULL DEFAULT 0;
      ALTER TABLE trainer_lesson_reports ADD COLUMN IF NOT EXISTS attendance_notes text;
      ALTER TABLE trainer_lesson_reports ADD COLUMN IF NOT EXISTS attendance_evidence_ref text;
      ALTER TABLE trainer_lesson_reports ADD COLUMN IF NOT EXISTS objectives text;
      ALTER TABLE trainer_lesson_reports ADD COLUMN IF NOT EXISTS incidents_occurred boolean NOT NULL DEFAULT false;
      ALTER TABLE trainer_lesson_reports ADD COLUMN IF NOT EXISTS incident_details text;
      ALTER TABLE trainer_lesson_reports ADD COLUMN IF NOT EXISTS looking_ahead text;
      ALTER TABLE trainer_lesson_reports ADD COLUMN IF NOT EXISTS trainer_sign_off_name varchar(255);
      ALTER TABLE trainer_lesson_reports ADD COLUMN IF NOT EXISTS trainer_signed_at timestamp;
      ALTER TABLE trainer_lesson_reports ADD COLUMN IF NOT EXISTS submission_deadline timestamp;
      ALTER TABLE trainer_lesson_reports ADD COLUMN IF NOT EXISTS is_late boolean NOT NULL DEFAULT false;
      ALTER TABLE trainer_lesson_reports ADD COLUMN IF NOT EXISTS epa_confirmed boolean NOT NULL DEFAULT false;
      ALTER TABLE trainer_lesson_reports ADD COLUMN IF NOT EXISTS epa_confirmed_by uuid;
      ALTER TABLE trainer_lesson_reports ADD COLUMN IF NOT EXISTS epa_confirmed_by_name varchar(255);
      ALTER TABLE trainer_lesson_reports ADD COLUMN IF NOT EXISTS epa_confirmed_at timestamp;
      ALTER TABLE trainer_lesson_reports ADD COLUMN IF NOT EXISTS epa_notes text;
      CREATE INDEX IF NOT EXISTS idx_trainer_reports_session ON trainer_lesson_reports (session_id);

      CREATE TABLE IF NOT EXISTS trainer_report_attachments (
        id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
        report_id uuid NOT NULL REFERENCES trainer_lesson_reports(id) ON DELETE CASCADE,
        trainer_id uuid NOT NULL,
        cloudinary_public_id varchar(512) NOT NULL,
        resource_type varchar(32) NOT NULL DEFAULT 'image',
        delivery_type varchar(32) NOT NULL DEFAULT 'authenticated',
        original_filename varchar(255) NOT NULL,
        file_format varchar(50),
        file_size integer NOT NULL DEFAULT 0,
        attachment_category varchar(64) NOT NULL DEFAULT 'other',
        uploaded_by uuid NOT NULL,
        upload_nonce varchar(128),
        created_at timestamp NOT NULL DEFAULT now()
      );
      CREATE INDEX IF NOT EXISTS idx_report_attach_report ON trainer_report_attachments (report_id);
      CREATE INDEX IF NOT EXISTS idx_report_attach_trainer ON trainer_report_attachments (trainer_id);
      CREATE UNIQUE INDEX IF NOT EXISTS uq_report_attach_public_id ON trainer_report_attachments (report_id, cloudinary_public_id);

      CREATE TABLE IF NOT EXISTS trainer_report_audit_logs (
        id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
        report_id uuid NOT NULL REFERENCES trainer_lesson_reports(id) ON DELETE CASCADE,
        action varchar(64) NOT NULL,
        actor_id uuid NOT NULL,
        actor_name varchar(255),
        actor_role varchar(64),
        details jsonb DEFAULT '{}'::jsonb,
        created_at timestamp NOT NULL DEFAULT now()
      );
      CREATE INDEX IF NOT EXISTS idx_report_audit_report ON trainer_report_audit_logs (report_id);
      CREATE TABLE IF NOT EXISTS exam_eligibility_overrides (
        id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
        trainee_id uuid NOT NULL,
        cohort_id uuid,
        exam_id uuid,
        granted_by uuid NOT NULL,
        granted_by_name varchar(255),
        reason text NOT NULL,
        is_active boolean NOT NULL DEFAULT true,
        expires_at timestamp,
        revoked_by uuid,
        revoked_at timestamp,
        revoke_reason text,
        created_at timestamp NOT NULL DEFAULT now(),
        updated_at timestamp NOT NULL DEFAULT now()
      );
      CREATE INDEX IF NOT EXISTS idx_exam_elig_override_trainee ON exam_eligibility_overrides (trainee_id);
      CREATE INDEX IF NOT EXISTS idx_exam_elig_override_active ON exam_eligibility_overrides (trainee_id, is_active);
    `);
    console.log("[lms-service] Auto-migration: ensured community & trainer report tables exist.");
  } catch (err) {
    console.error("[lms-service] Failed to ensure DB schema:", err);
  }

  // Master curriculum (migration 0008, copied unchanged). schema.ts uses these
  // columns, so weeks/lessons/quizzes can't be read without them. All
  // IF NOT EXISTS: does nothing where 0008 already ran. No data is backfilled.
  try {
    await queryClient.unsafe(`
      -- Phase 1: Additive Master Curriculum & Cohort Versioning Schema (Non-Destructive)
      -- Safe to run multiple times (idempotent); preserves all existing tables, columns, and rows.

      CREATE TABLE IF NOT EXISTS master_curricula (
        id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
        code varchar(64) NOT NULL UNIQUE,
        title varchar(255) NOT NULL,
        description text,
        is_active boolean NOT NULL DEFAULT true,
        created_by uuid,
        created_at timestamp NOT NULL DEFAULT now(),
        updated_at timestamp NOT NULL DEFAULT now()
      );

      CREATE TABLE IF NOT EXISTS curriculum_revisions (
        id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
        curriculum_id uuid NOT NULL REFERENCES master_curricula(id) ON DELETE RESTRICT,
        version_label varchar(32) NOT NULL,
        version_number integer NOT NULL,
        change_classification varchar(32) NOT NULL DEFAULT 'initial',
        status varchar(32) NOT NULL DEFAULT 'draft',
        summary text,
        effective_from timestamp,
        published_by uuid,
        published_at timestamp,
        parent_revision_id uuid,
        created_by uuid,
        created_at timestamp NOT NULL DEFAULT now(),
        updated_at timestamp NOT NULL DEFAULT now()
      );
      CREATE UNIQUE INDEX IF NOT EXISTS uq_curriculum_revision_version ON curriculum_revisions (curriculum_id, version_number);
      CREATE INDEX IF NOT EXISTS idx_curriculum_revision_status ON curriculum_revisions (status);

      CREATE TABLE IF NOT EXISTS curriculum_modules (
        id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
        revision_id uuid NOT NULL REFERENCES curriculum_revisions(id) ON DELETE RESTRICT,
        title varchar(255) NOT NULL,
        description text,
        order_index integer NOT NULL DEFAULT 0,
        created_at timestamp NOT NULL DEFAULT now(),
        updated_at timestamp NOT NULL DEFAULT now()
      );
      CREATE INDEX IF NOT EXISTS idx_curriculum_modules_rev ON curriculum_modules (revision_id);

      CREATE TABLE IF NOT EXISTS cohort_curriculum_bindings (
        id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
        cohort_id uuid NOT NULL,
        cohort_name varchar(255),
        revision_id uuid NOT NULL REFERENCES curriculum_revisions(id) ON DELETE RESTRICT,
        is_pinned boolean NOT NULL DEFAULT true,
        bound_by uuid,
        bound_at timestamp NOT NULL DEFAULT now(),
        previous_revision_id uuid,
        upgrade_reason text,
        created_at timestamp NOT NULL DEFAULT now(),
        updated_at timestamp NOT NULL DEFAULT now()
      );
      CREATE UNIQUE INDEX IF NOT EXISTS uq_cohort_curriculum_binding ON cohort_curriculum_bindings (cohort_id);
      CREATE INDEX IF NOT EXISTS idx_cohort_binding_rev ON cohort_curriculum_bindings (revision_id);

      CREATE TABLE IF NOT EXISTS cohort_week_schedules (
        id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
        cohort_id uuid NOT NULL,
        week_number integer NOT NULL,
        master_week_id uuid,
        unlock_date timestamp,
        practical_required boolean NOT NULL DEFAULT true,
        quiz_required boolean NOT NULL DEFAULT true,
        created_at timestamp NOT NULL DEFAULT now(),
        updated_at timestamp NOT NULL DEFAULT now()
      );
      CREATE UNIQUE INDEX IF NOT EXISTS uq_cohort_week_schedule ON cohort_week_schedules (cohort_id, week_number);
      CREATE INDEX IF NOT EXISTS idx_cohort_week_schedule_cohort ON cohort_week_schedules (cohort_id);

      CREATE TABLE IF NOT EXISTS curriculum_audit_logs (
        id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
        curriculum_id uuid,
        revision_id uuid,
        cohort_id uuid,
        action varchar(64) NOT NULL,
        change_classification varchar(32),
        actor_id uuid,
        actor_role varchar(64),
        reason text,
        details jsonb DEFAULT '{}'::jsonb,
        created_at timestamp NOT NULL DEFAULT now()
      );
      CREATE INDEX IF NOT EXISTS idx_curriculum_audit_rev ON curriculum_audit_logs (revision_id);
      CREATE INDEX IF NOT EXISTS idx_curriculum_audit_cohort ON curriculum_audit_logs (cohort_id);

      -- Additive nullable columns on existing tables (preserving cohort_id and historical records)
      ALTER TABLE weeks ADD COLUMN IF NOT EXISTS curriculum_revision_id uuid;
      ALTER TABLE weeks ADD COLUMN IF NOT EXISTS module_id uuid;
      ALTER TABLE weeks ADD COLUMN IF NOT EXISTS is_archived boolean NOT NULL DEFAULT false;

      ALTER TABLE lessons ADD COLUMN IF NOT EXISTS curriculum_revision_id uuid;
      ALTER TABLE lessons ADD COLUMN IF NOT EXISTS is_archived boolean NOT NULL DEFAULT false;

      ALTER TABLE quizzes ADD COLUMN IF NOT EXISTS curriculum_revision_id uuid;
      ALTER TABLE quizzes ADD COLUMN IF NOT EXISTS is_archived boolean NOT NULL DEFAULT false;

      ALTER TABLE progress ADD COLUMN IF NOT EXISTS curriculum_revision_id uuid;
      ALTER TABLE quiz_attempts ADD COLUMN IF NOT EXISTS curriculum_revision_id uuid;
    `);
    console.log("[lms-service] Auto-migration: ensured master curriculum tables and columns exist.");
  } catch (err) {
    console.error("[lms-service] Failed to ensure master curriculum schema (migration 0008):", err);
  }
}

// Exams whose time ran out (routes/lms.ts). Runs after the schema check.
//   EXAM_TIMEOUT_SWEEP=false    turns off closing abandoned exams (default on, every 5 minutes)
//   EXAM_TIMEOUT_REPAIR=apply   scores timed-out sessions closed without a score (default: report only)
function startExamTimeoutJobs() {
  const repair = (process.env.EXAM_TIMEOUT_REPAIR || "report").toLowerCase();
  repairUnscoredTimedOutSessions(repair === "apply").catch((err) =>
    console.error("[exam-timeout] Repair check failed:", err)
  );

  if ((process.env.EXAM_TIMEOUT_SWEEP || "true").toLowerCase() === "false") {
    console.log("[exam-timeout] Sweep of abandoned exams is off (EXAM_TIMEOUT_SWEEP=false).");
    return;
  }
  let running = false;
  const run = () => {
    if (running) return;
    running = true;
    sweepTimedOutExamSessions()
      .catch((err) => console.error("[exam-timeout] Sweep failed:", err))
      .finally(() => {
        running = false;
      });
  };
  run();
  setInterval(run, 5 * 60 * 1000).unref();
}

async function bootstrap() {
  // Schema first, so no request runs against missing columns. ensureDbColumns
  // logs its own failures, so the service still starts if a statement fails.
  await ensureDbColumns().catch((err) => console.error("[lms-service] DB schema init error:", err));

  app.listen(PORT, HOST, () => {
    console.log(`[lms-service] Running on ${HOST}:${PORT}`);

    startExamTimeoutJobs();

    if (process.env.RABBITMQ_URL) {
      connectRabbitMQ(process.env.RABBITMQ_URL)
        .then(() => setupConsumers())
        .catch((err) => console.error("[lms-service] RabbitMQ connection error:", err));
    }
  });
}

bootstrap().catch(console.error);
