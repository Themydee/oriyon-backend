import { db } from "../index";
import { hashToken, generateOneTimeToken } from "../utils/tokens";
import { authUsers, setupTokens } from "../db/schema";
import { publishEvent } from "../rabbitmq";
import { EVENTS } from "../types";
import { resolveFrontendUrl } from "../utils/urlHelper";

// ─────────────────────────────────────────────
// handleUserCreated
//
// Triggered by: user.created  (published by user-service)
//
// What it does:
//   1. Creates an auth record for the new user
//      (no password yet — isActive = false)
//   2. Generates a one-time setup token (24hr expiry)
//   3. Publishes user.setup_requested so
//      notifications-service sends the welcome
//      email with the set-password link
//
// Idempotency:
//   - Checks by BOTH userId AND email to prevent duplicate key crashes
//     (RabbitMQ can redeliver messages on reconnect)
//   - If user exists but has no password: resend the setup email
//   - If user exists and has a password: skip silently (already active)
// ─────────────────────────────────────────────

interface UserCreatedPayload {
  userId: string;
  email: string;
  firstName: string;
  lastName: string;
  role: string;
  assignedState?: string | null;
  assignedLga?: string | null;
  assignedZone?: string | null;
  isCooperativeOnly?: boolean;
}

export async function handleUserCreated(payload: Record<string, unknown>) {
  const { userId, email, firstName, lastName, role, assignedState, assignedLga, assignedZone, isCooperativeOnly } =
    payload as unknown as UserCreatedPayload;

  if (!userId || !email) {
    console.error("[auth-service][handleUserCreated] Missing required fields:", payload);
    return;
  }

  try {
    const { eq, or } = await import("drizzle-orm");

    // ── 1. Idempotency check — look up by both userId AND email ──────────────
    const [existing] = await db
      .select()
      .from(authUsers)
      .where(or(eq(authUsers.id, userId), eq(authUsers.email, email)))
      .limit(1);

    if (existing) {
      const updateData: any = {
        isCooperativeOnly: isCooperativeOnly ?? false,
        revokedAt: null, // approved again
        updatedAt: new Date(),
      };

      if (existing.passwordHash) {
        if (!existing.isActive) {
          updateData.isActive = true;
          await db
            .update(authUsers)
            .set(updateData)
            .where(eq(authUsers.id, existing.id));
          console.log(`[auth-service][handleUserCreated] Reactivated existing user ${email}`);
        } else {
          await db
            .update(authUsers)
            .set(updateData)
            .where(eq(authUsers.id, existing.id));
          console.log(`[auth-service][handleUserCreated] User ${email} already active — updated fields`);
        }
        await publishEvent("user.activated", {
          userId: existing.id,
          isActive: true,
        });
        return;
      }

      // Auth record exists but no password set → resend the setup email
      console.log(`[auth-service][handleUserCreated] User ${email} exists without password — updating and resending setup email`);

      await db
        .update(authUsers)
        .set(updateData)
        .where(eq(authUsers.id, existing.id));

      // Always issue a fresh setup token. Tokens are stored hashed, so an
      // existing one cannot be read back to re-send; the new email's link is
      // the one that works.
      const token = generateOneTimeToken();
      const expiresAt = new Date(Date.now() + 7 * 24 * 60 * 60 * 1000); // 1 week
      await db.delete(setupTokens).where(eq(setupTokens.userId, existing.id));
      await db.insert(setupTokens).values({ userId: existing.id, token: hashToken(token), expiresAt });
      console.log(`[auth-service][handleUserCreated] Issued a fresh setup token for ${email}`);

      const frontendUrl = resolveFrontendUrl((payload as any).baseUrl || (payload as any).origin);

      await publishEvent(EVENTS.USER_SETUP_REQUESTED, {
        userId: existing.id,
        email: existing.email,
        firstName,
        lastName,
        token,
        expiresAt: expiresAt.toISOString(),
        baseUrl: frontendUrl,
        setupLink: `${frontendUrl}/auth/setup?token=${token}`,
      });

      console.log(`[auth-service][handleUserCreated] Setup email re-queued for ${email}`);
      return;
    }

    // ── 2. New user — create auth record ─────────────────────────────────────
    await db.insert(authUsers).values({
      id: userId,          // same UUID as user-service — critical
      email,
      passwordHash: null,
      role: role as any,
      assignedState: assignedState || null,
      assignedLga: assignedLga || null,
      assignedZone: assignedZone || null,
      isCooperativeOnly: isCooperativeOnly ?? false,
      isActive: false,
    });

    // ── 3. Generate one-time setup token ─────────────────────────────────────
    const token = generateOneTimeToken();
    const expiresAt = new Date(Date.now() + 7 * 24 * 60 * 60 * 1000); // 1 week

    await db.insert(setupTokens).values({ userId, token: hashToken(token), expiresAt });

    const frontendUrl = resolveFrontendUrl((payload as any).baseUrl || (payload as any).origin);

    // ── 4. Publish — notifications-service sends the welcome email ────────────
    await publishEvent(EVENTS.USER_SETUP_REQUESTED, {
      userId,
      email,
      firstName,
      lastName,
      token,
      expiresAt: expiresAt.toISOString(),
      baseUrl: frontendUrl,
      setupLink: `${frontendUrl}/auth/setup?token=${token}`,
    });

    console.log(`[auth-service][handleUserCreated] Auth record + setup token created for ${email}`);
  } catch (err) {
    console.error("[auth-service][handleUserCreated] Error:", err);
    throw err; // rethrow so rabbitmq.ts nacks the message
  }
}