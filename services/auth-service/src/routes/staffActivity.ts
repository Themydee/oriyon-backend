// src/routes/staffActivity.ts
//
// Staff sign-in activity for the admin "Staff & Referrals" page. Read-only:
// everything comes from login_events, which every sign-in attempt already
// writes (routes/auth.ts recordLoginEvent).
//
//   GET /auth/admin/staff-logins?period=today|7d|30d|all
//   GET /auth/admin/staff-logins/:userId   (that person's last 50 events)
//
// Admin only. A "sign-in" is a completed one: event "login" with success,
// which is written after the 2FA step for roles that use 2FA. The password
// step alone (reason mfa_pending) is not counted.

import { Router, Request, Response } from "express";
import { sql } from "drizzle-orm";
import { db } from "../index";

const router = Router();

// Roles shown on the page.
const STAFF_ROLES = ["admin", "sub_admin", "applicant_verifier"];

// Failed attempts that say something about the account: wrong password,
// lock-outs and wrong 2FA codes. Unknown emails have no account to show.
const FAILED_EVENTS = ["login", "mfa_verify", "mfa_setup"];

type Period = "today" | "7d" | "30d" | "all";

// Start of the period in UTC. "Today" starts at midnight in Lagos (UTC+1, no
// daylight saving). login_events.created_at is stored in UTC.
export function periodStart(period: Period, now = new Date()): Date | null {
  const DAY = 24 * 60 * 60 * 1000;
  const LAGOS_OFFSET = 60 * 60 * 1000;
  if (period === "all") return null;
  if (period === "today") {
    const lagosMidnight = Math.floor((now.getTime() + LAGOS_OFFSET) / DAY) * DAY - LAGOS_OFFSET;
    return new Date(lagosMidnight);
  }
  return new Date(now.getTime() - (period === "7d" ? 7 : 30) * DAY);
}

function parsePeriod(value: unknown): Period | null {
  const v = typeof value === "string" && value ? value : "7d";
  return v === "today" || v === "7d" || v === "30d" || v === "all" ? v : null;
}

function isAdmin(req: Request): boolean {
  return String(req.headers["x-user-role"] || "").toLowerCase() === "admin";
}

const rowsOf = (result: unknown): any[] =>
  (result as any)?.rows ?? (Array.isArray(result) ? (result as any[]) : []);

router.get("/admin/staff-logins", async (req: Request, res: Response) => {
  if (!isAdmin(req)) return res.status(403).json({ error: "Forbidden — admin only" });
  const period = parsePeriod(req.query.period);
  if (!period) return res.status(400).json({ error: "period must be today, 7d, 30d or all." });
  const from = periodStart(period);
  // Before 1970 means "no lower limit", so one query serves every period.
  const fromIso = (from ?? new Date(0)).toISOString();

  try {
    // Events are matched to an account by user id, or by email for events
    // written without an id. Only staff emails are scanned.
    const result = await db.execute(sql`
      WITH staff AS (
        SELECT id, LOWER(TRIM(email)) AS email, role, is_active, revoked_at, mfa_enabled_at
        FROM auth_users
        WHERE LOWER(role) IN (${sql.join(STAFF_ROLES.map((r) => sql`${r}`), sql`, `)})
      ),
      ev AS (
        SELECT s.id AS staff_id, e.event, e.success, e.reason, e.created_at
        FROM login_events e
        JOIN staff s ON e.user_id = s.id OR (e.user_id IS NULL AND e.email = s.email)
      )
      SELECT
        s.id, s.email, s.role, s.is_active, s.revoked_at, s.mfa_enabled_at,
        (SELECT MAX(created_at) FROM ev WHERE ev.staff_id = s.id AND ev.event = 'login' AND ev.success) AS last_sign_in,
        (SELECT COUNT(*) FROM ev WHERE ev.staff_id = s.id AND ev.event = 'login' AND ev.success
           AND ev.created_at >= ${fromIso}::timestamp)::int AS sign_ins,
        (SELECT COUNT(*) FROM ev WHERE ev.staff_id = s.id AND NOT ev.success
           AND ev.event IN (${sql.join(FAILED_EVENTS.map((e) => sql`${e}`), sql`, `)})
           AND ev.reason <> 'mfa_pending'
           AND ev.created_at >= ${fromIso}::timestamp)::int AS failed_attempts
      FROM staff s
      ORDER BY last_sign_in DESC NULLS LAST, s.email
    `);

    const staff = rowsOf(result).map((r) => ({
      userId: r.id,
      email: r.email,
      role: r.role,
      isActive: r.is_active === true && !r.revoked_at,
      mfaEnabled: !!r.mfa_enabled_at,
      lastSignIn: r.last_sign_in ? new Date(r.last_sign_in).toISOString() : null,
      signIns: Number(r.sign_ins || 0),
      failedAttempts: Number(r.failed_attempts || 0),
    }));

    res.set("Cache-Control", "no-store");
    return res.json({ period, from: from ? from.toISOString() : null, generatedAt: new Date().toISOString(), staff });
  } catch (err) {
    console.error("[auth] staff-logins error:", err);
    return res.status(500).json({ error: "Failed to load staff sign-ins" });
  }
});

router.get("/admin/staff-logins/:userId", async (req: Request, res: Response) => {
  if (!isAdmin(req)) return res.status(403).json({ error: "Forbidden — admin only" });
  const { userId } = req.params;
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(userId)) {
    return res.status(400).json({ error: "Invalid user ID" });
  }

  try {
    const result = await db.execute(sql`
      WITH target AS (
        SELECT id, LOWER(TRIM(email)) AS email FROM auth_users
        WHERE id = ${userId}::uuid
          AND LOWER(role) IN (${sql.join(STAFF_ROLES.map((r) => sql`${r}`), sql`, `)})
      )
      SELECT e.event, e.success, e.reason, e.ip, e.user_agent, e.created_at
      FROM login_events e, target t
      WHERE e.user_id = t.id OR (e.user_id IS NULL AND e.email = t.email)
      ORDER BY e.created_at DESC
      LIMIT 50
    `);
    const events = rowsOf(result).map((r) => ({
      event: r.event,
      success: r.success === true,
      reason: r.reason,
      ip: r.ip ?? null,
      userAgent: r.user_agent ?? null,
      createdAt: new Date(r.created_at).toISOString(),
    }));
    res.set("Cache-Control", "no-store");
    return res.json({ userId, events });
  } catch (err) {
    console.error("[auth] staff-logins detail error:", err);
    return res.status(500).json({ error: "Failed to load sign-in history" });
  }
});

export default router;
