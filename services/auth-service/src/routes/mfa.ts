// src/routes/mfa.ts
//
// Two-step sign-in (2FA). After a correct password, POST /auth/login (and
// POST /auth/set-password) answer { mfa: "verify" | "setup", mfaToken }
// instead of tokens for roles that need 2FA (utils/mfa.ts). Then:
//
//   POST /auth/mfa/setup/start    { mfaToken }          -> { secret, otpauthUri }
//   POST /auth/mfa/setup/confirm  { mfaToken, code }    -> session + recoveryCodes (shown once)
//   POST /auth/mfa/verify         { mfaToken, code }    -> session
//                                 { mfaToken, recoveryCode }
//   POST /auth/admin/mfa/reset    { userId }            (admin, not for themselves)
//
// Limits: each mfaToken lasts 10 minutes and allows 5 code attempts; each user
// gets at most 10 code attempts per 15 minutes across all tokens. An accepted
// code can't be used again. Every outcome is written to login_events.

import { Router, Request, Response } from "express";
import { and, count, eq, isNull, or, lt, sql } from "drizzle-orm";
import { db } from "../index";
import { authUsers, mfaChallenges, mfaRecoveryCodes, refreshTokens } from "../db/schema";
import { completeSignIn, recordLoginEvent } from "./auth";
import { sessionResponse } from "../utils/sessionCookies";
import { hashToken } from "../utils/tokens";
import {
  MFA_CONFIGURED,
  MFA_ISSUER,
  decryptSecret,
  encryptSecret,
  generateRecoveryCodes,
  generateSecret,
  hashRecoveryCode,
  normalizeRecoveryCode,
  otpauthUri,
  verifyTotp,
} from "../utils/mfa";
import { MAX_CHALLENGE_ATTEMPTS, MfaPurpose } from "../utils/mfaChallenge";

const router = Router();

const MFA_ATTEMPTS_PER_USER = 10;
const MFA_ATTEMPT_WINDOW_MINUTES = 15;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

type Challenge = typeof mfaChallenges.$inferSelect;
type AuthUser = typeof authUsers.$inferSelect;

const CHALLENGE_INVALID = {
  error: "This sign-in has expired or was already used. Please sign in again.",
  code: "mfa_challenge_invalid",
};
const UNAVAILABLE = { error: "Two-step verification is temporarily unavailable. Please contact the platform team." };

class Conflict extends Error {}

// Per-user code attempts in a fixed window, counted with one atomic upsert in
// login_attempt_counters (key "mfa:<userId>"). Cleared on success.
async function reserveMfaAttempt(userId: string): Promise<boolean> {
  const key = `mfa:${userId}`;
  const rows = await db.execute(sql`
    INSERT INTO login_attempt_counters (email, attempts, window_start)
    VALUES (${key}, 1, now())
    ON CONFLICT (email) DO UPDATE SET
      attempts = CASE
        WHEN login_attempt_counters.window_start < now() - make_interval(mins => ${MFA_ATTEMPT_WINDOW_MINUTES}) THEN 1
        ELSE login_attempt_counters.attempts + 1
      END,
      window_start = CASE
        WHEN login_attempt_counters.window_start < now() - make_interval(mins => ${MFA_ATTEMPT_WINDOW_MINUTES}) THEN now()
        ELSE login_attempt_counters.window_start
      END
    RETURNING attempts
  `);
  const row = ((rows as any).rows ?? rows)[0];
  return Number(row?.attempts ?? 0) <= MFA_ATTEMPTS_PER_USER;
}

async function clearMfaAttempts(userId: string) {
  try {
    await db.execute(sql`DELETE FROM login_attempt_counters WHERE email = ${`mfa:${userId}`}`);
  } catch (err) {
    console.warn("[auth][mfa] clearMfaAttempts warning:", err);
  }
}

// Finds a live challenge for this purpose. With countAttempt, also counts one
// attempt against it in the same statement, so parallel guesses can't exceed
// the limit.
async function findChallenge(raw: unknown, purpose: MfaPurpose, countAttempt: boolean): Promise<Challenge | null> {
  if (typeof raw !== "string" || !/^[0-9a-f]{64}$/.test(raw)) return null;
  const where = and(
    eq(mfaChallenges.token, hashToken(raw)),
    eq(mfaChallenges.purpose, purpose),
    isNull(mfaChallenges.usedAt),
    lt(mfaChallenges.attempts, MAX_CHALLENGE_ATTEMPTS),
  );
  const [row] = countAttempt
    ? await db
        .update(mfaChallenges)
        .set({ attempts: sql`${mfaChallenges.attempts} + 1` })
        .where(where)
        .returning()
    : await db.select().from(mfaChallenges).where(where).limit(1);
  if (!row || row.expiresAt < new Date()) return null;
  return row;
}

async function closeChallenge(id: string): Promise<boolean> {
  const rows = await db
    .update(mfaChallenges)
    .set({ usedAt: new Date() })
    .where(and(eq(mfaChallenges.id, id), isNull(mfaChallenges.usedAt)))
    .returning({ id: mfaChallenges.id });
  return rows.length > 0;
}

// The account must still be allowed to sign in.
async function loadUser(userId: string): Promise<AuthUser | null> {
  const [user] = await db.select().from(authUsers).where(eq(authUsers.id, userId)).limit(1);
  if (!user || !user.isActive || user.revokedAt || !user.passwordHash) return null;
  return user;
}

function attemptsLeft(ch: Challenge): number {
  return Math.max(0, MAX_CHALLENGE_ATTEMPTS - ch.attempts);
}

function wrongCode(res: Response, ch: Challenge, message: string) {
  const left = attemptsLeft(ch);
  return res.status(400).json({
    error: left > 0 ? message : "Too many wrong codes. Please sign in again.",
    code: left > 0 ? "mfa_wrong_code" : "mfa_challenge_invalid",
    attemptsLeft: left,
  });
}

// ─────────────────────────────────────────────
// POST /auth/mfa/setup/start
// ─────────────────────────────────────────────
router.post("/mfa/setup/start", async (req: Request, res: Response) => {
  if (!MFA_CONFIGURED) return res.status(503).json(UNAVAILABLE);
  try {
    const ch = await findChallenge(req.body?.mfaToken, "setup", false);
    if (!ch) return res.status(401).json(CHALLENGE_INVALID);

    const user = await loadUser(ch.userId);
    if (!user || user.mfaSecretEnc) {
      await closeChallenge(ch.id);
      return res.status(401).json(CHALLENGE_INVALID);
    }

    // The same secret if setup is started again with this token (page reload).
    let secret: string;
    if (ch.pendingSecretEnc) {
      secret = decryptSecret(ch.pendingSecretEnc, user.id);
    } else {
      secret = generateSecret();
      const saved = await db
        .update(mfaChallenges)
        .set({ pendingSecretEnc: encryptSecret(secret, user.id) })
        .where(and(eq(mfaChallenges.id, ch.id), isNull(mfaChallenges.pendingSecretEnc)))
        .returning({ id: mfaChallenges.id });
      if (saved.length === 0) {
        // Another request saved one first: use that.
        const [again] = await db.select().from(mfaChallenges).where(eq(mfaChallenges.id, ch.id)).limit(1);
        if (!again?.pendingSecretEnc) return res.status(401).json(CHALLENGE_INVALID);
        secret = decryptSecret(again.pendingSecretEnc, user.id);
      }
    }

    res.set("Cache-Control", "no-store");
    return res.json({ secret, otpauthUri: otpauthUri(secret, user.email), issuer: MFA_ISSUER, account: user.email });
  } catch (err) {
    console.error("[auth][mfa] setup/start error:", err);
    return res.status(500).json({ error: "Internal server error" });
  }
});

// ─────────────────────────────────────────────
// POST /auth/mfa/setup/confirm
// ─────────────────────────────────────────────
router.post("/mfa/setup/confirm", async (req: Request, res: Response) => {
  if (!MFA_CONFIGURED) return res.status(503).json(UNAVAILABLE);
  try {
    const ch = await findChallenge(req.body?.mfaToken, "setup", true);
    if (!ch) return res.status(401).json(CHALLENGE_INVALID);
    if (!ch.pendingSecretEnc) return res.status(400).json({ error: "Please start the setup first." });

    const user = await loadUser(ch.userId);
    if (!user || user.mfaSecretEnc) {
      await closeChallenge(ch.id);
      return res.status(401).json(CHALLENGE_INVALID);
    }
    if (!(await reserveMfaAttempt(user.id))) {
      await recordLoginEvent(req, "mfa_setup", false, "locked_out", user);
      return res.status(429).json({ error: `Too many attempts. Please wait ${MFA_ATTEMPT_WINDOW_MINUTES} minutes and sign in again.` });
    }

    const secret = decryptSecret(ch.pendingSecretEnc, user.id);
    const step = verifyTotp(secret, req.body?.code);
    if (step === null) {
      await recordLoginEvent(req, "mfa_setup", false, "wrong_code", user);
      return wrongCode(res, ch, "That code didn't match. Make sure your phone sets its time automatically, then enter the newest code.");
    }

    const recoveryCodes = generateRecoveryCodes();
    try {
      await db.transaction(async (tx) => {
        const closed = await tx
          .update(mfaChallenges)
          .set({ usedAt: new Date() })
          .where(and(eq(mfaChallenges.id, ch.id), isNull(mfaChallenges.usedAt)))
          .returning({ id: mfaChallenges.id });
        if (closed.length === 0) throw new Conflict();

        const enabled = await tx
          .update(authUsers)
          .set({ mfaSecretEnc: encryptSecret(secret, user.id), mfaEnabledAt: new Date(), mfaLastStep: step, updatedAt: new Date() })
          .where(and(eq(authUsers.id, user.id), isNull(authUsers.mfaSecretEnc)))
          .returning({ id: authUsers.id });
        if (enabled.length === 0) throw new Conflict();

        await tx.delete(mfaRecoveryCodes).where(eq(mfaRecoveryCodes.userId, user.id));
        await tx.insert(mfaRecoveryCodes).values(
          recoveryCodes.map((code) => ({ userId: user.id, codeHash: hashRecoveryCode(user.id, normalizeRecoveryCode(code)!) })),
        );
      });
    } catch (err) {
      if (err instanceof Conflict) return res.status(401).json(CHALLENGE_INVALID);
      throw err;
    }

    await clearMfaAttempts(user.id);
    await recordLoginEvent(req, "mfa_setup", true, "ok", user);
    const session = await completeSignIn(req, user, true);
    res.set("Cache-Control", "no-store");
    return res.json(sessionResponse(req, res, { ...session, recoveryCodes }));
  } catch (err) {
    console.error("[auth][mfa] setup/confirm error:", err);
    return res.status(500).json({ error: "Internal server error" });
  }
});

// ─────────────────────────────────────────────
// POST /auth/mfa/verify
// ─────────────────────────────────────────────
router.post("/mfa/verify", async (req: Request, res: Response) => {
  if (!MFA_CONFIGURED) return res.status(503).json(UNAVAILABLE);
  try {
    const ch = await findChallenge(req.body?.mfaToken, "verify", true);
    if (!ch) return res.status(401).json(CHALLENGE_INVALID);

    const user = await loadUser(ch.userId);
    if (!user || !user.mfaSecretEnc) {
      // e.g. an admin reset this user's 2FA meanwhile: sign in again to set it up.
      await closeChallenge(ch.id);
      return res.status(401).json(CHALLENGE_INVALID);
    }
    if (!(await reserveMfaAttempt(user.id))) {
      await recordLoginEvent(req, "mfa_verify", false, "locked_out", user);
      return res.status(429).json({ error: `Too many attempts. Please wait ${MFA_ATTEMPT_WINDOW_MINUTES} minutes and sign in again.` });
    }

    let reason: "ok" | "ok_recovery_code";
    if (req.body?.recoveryCode !== undefined) {
      const normalized = normalizeRecoveryCode(req.body.recoveryCode);
      const used = normalized
        ? await db
            .update(mfaRecoveryCodes)
            .set({ usedAt: new Date() })
            .where(
              and(
                eq(mfaRecoveryCodes.userId, user.id),
                eq(mfaRecoveryCodes.codeHash, hashRecoveryCode(user.id, normalized)),
                isNull(mfaRecoveryCodes.usedAt),
              ),
            )
            .returning({ id: mfaRecoveryCodes.id })
        : [];
      if (used.length === 0) {
        await recordLoginEvent(req, "mfa_verify", false, "wrong_recovery_code", user);
        return wrongCode(res, ch, "That backup code isn't valid or has already been used.");
      }
      reason = "ok_recovery_code";
    } else {
      let secret: string;
      try {
        secret = decryptSecret(user.mfaSecretEnc, user.id);
      } catch (decryptErr) {
        console.error(`[auth][mfa] Could not decrypt the 2FA secret of user ${user.id} (MFA_ENCRYPTION_KEY changed?):`, decryptErr);
        await recordLoginEvent(req, "mfa_verify", false, "secret_unreadable", user);
        return res.status(500).json({ error: "Your two-step verification needs to be reset by an admin." });
      }
      const step = verifyTotp(secret, req.body?.code);
      if (step === null) {
        await recordLoginEvent(req, "mfa_verify", false, "wrong_code", user);
        return wrongCode(res, ch, "That code didn't match. Enter the newest code from your authenticator app.");
      }
      // Each code works once: only a newer time step than the last one used.
      const accepted = await db
        .update(authUsers)
        .set({ mfaLastStep: step })
        .where(and(eq(authUsers.id, user.id), or(isNull(authUsers.mfaLastStep), lt(authUsers.mfaLastStep, step))))
        .returning({ id: authUsers.id });
      if (accepted.length === 0) {
        await recordLoginEvent(req, "mfa_verify", false, "code_reused", user);
        return wrongCode(res, ch, "That code was already used. Wait for the next code and enter it.");
      }
      reason = "ok";
    }

    if (!(await closeChallenge(ch.id))) return res.status(401).json(CHALLENGE_INVALID);

    await clearMfaAttempts(user.id);
    await recordLoginEvent(req, "mfa_verify", true, reason, user);
    const session = await completeSignIn(req, user, true);

    const [remaining] = await db
      .select({ n: count() })
      .from(mfaRecoveryCodes)
      .where(and(eq(mfaRecoveryCodes.userId, user.id), isNull(mfaRecoveryCodes.usedAt)));

    res.set("Cache-Control", "no-store");
    return res.json(sessionResponse(req, res, { ...session, recoveryCodesRemaining: Number(remaining?.n ?? 0) }));
  } catch (err) {
    console.error("[auth][mfa] verify error:", err);
    return res.status(500).json({ error: "Internal server error" });
  }
});

// ─────────────────────────────────────────────
// POST /auth/admin/mfa/reset  (admin only; the gateway checks too)
// Clears the user's 2FA and backup codes and ends all their sessions. They set
// up 2FA again at their next sign-in.
// ─────────────────────────────────────────────
router.post("/admin/mfa/reset", async (req: Request, res: Response) => {
  const role = String(req.headers["x-user-role"] || "").toLowerCase();
  const actorId = String(req.headers["x-user-id"] || "");
  if (role !== "admin" || !actorId) return res.status(403).json({ error: "Only admins can reset two-step verification." });

  const userId = req.body?.userId;
  if (typeof userId !== "string" || !UUID.test(userId)) return res.status(400).json({ error: "userId is required." });
  if (userId === actorId) {
    return res.status(400).json({ error: "You can't reset your own two-step verification. Use a backup code, or ask another admin." });
  }

  try {
    const [target] = await db
      .select({ id: authUsers.id, email: authUsers.email, role: authUsers.role, mfaEnabledAt: authUsers.mfaEnabledAt })
      .from(authUsers)
      .where(eq(authUsers.id, userId))
      .limit(1);
    if (!target) return res.status(404).json({ error: "User not found." });

    await db.transaction(async (tx) => {
      await tx
        .update(authUsers)
        .set({ mfaSecretEnc: null, mfaEnabledAt: null, mfaLastStep: null, updatedAt: new Date() })
        .where(eq(authUsers.id, userId));
      await tx.delete(mfaRecoveryCodes).where(eq(mfaRecoveryCodes.userId, userId));
      await tx.delete(refreshTokens).where(eq(refreshTokens.userId, userId));
      await tx
        .update(mfaChallenges)
        .set({ usedAt: new Date() })
        .where(and(eq(mfaChallenges.userId, userId), isNull(mfaChallenges.usedAt)));
    });

    await recordLoginEvent(req, "mfa_reset", true, `by_admin:${actorId}`.slice(0, 50), target);
    console.log(`[auth][mfa] 2FA reset for ${target.id} by admin ${actorId}`);
    return res.json({
      message: target.mfaEnabledAt
        ? "Two-step verification was reset. They will set it up again at their next sign-in."
        : "This account had not set up two-step verification. Their sessions were ended.",
    });
  } catch (err) {
    console.error("[auth][mfa] admin reset error:", err);
    return res.status(500).json({ error: "Internal server error" });
  }
});

export default router;
