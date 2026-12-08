// src/utils/mfaChallenge.ts
//
// Starts the 2FA step after a correct password (login or first-time
// set-password). The client gets a random token (stored hashed), valid for
// MFA_CHALLENGE_MINUTES and MAX_CHALLENGE_ATTEMPTS code attempts, used once.
// Starting a new challenge closes the user's earlier open ones.

import { and, eq, isNull } from "drizzle-orm";
import { db } from "../index";
import { mfaChallenges } from "../db/schema";
import { generateOneTimeToken, hashToken } from "./tokens";

export const MFA_CHALLENGE_MINUTES = 10;
export const MAX_CHALLENGE_ATTEMPTS = 5;

export type MfaPurpose = "verify" | "setup";

export async function createMfaChallenge(
  user: { id: string; mfaSecretEnc: string | null },
  event: "login" | "set_password",
): Promise<{ mfa: MfaPurpose; mfaToken: string; expiresInSeconds: number }> {
  const purpose: MfaPurpose = user.mfaSecretEnc ? "verify" : "setup";
  const token = generateOneTimeToken();

  await db
    .update(mfaChallenges)
    .set({ usedAt: new Date() })
    .where(and(eq(mfaChallenges.userId, user.id), isNull(mfaChallenges.usedAt)));

  await db.insert(mfaChallenges).values({
    userId: user.id,
    token: hashToken(token),
    purpose,
    event,
    expiresAt: new Date(Date.now() + MFA_CHALLENGE_MINUTES * 60 * 1000),
  });

  return { mfa: purpose, mfaToken: token, expiresInSeconds: MFA_CHALLENGE_MINUTES * 60 };
}
