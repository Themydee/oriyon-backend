// src/utils/referralCode.ts
//
// Personal referral codes: /apply?ref=CODE on the website. The code is stored
// on the person's user record; applications keep whichever code the applicant
// arrived with (applications-service utils/referral.ts). Same character rules
// as there: capitals, digits, "-" and "_", at most 64 characters.
//
// Format: STATE-FIRSTNAME-XXX, e.g. OYO-TEMIDAYO-7K2. Readable, so people trust
// the link, with three random characters so two people with the same name and
// state still get different codes. A code is never changed once given, so old
// links keep counting.

import crypto from "crypto";
import { and, eq, isNull } from "drizzle-orm";
import { db } from "../index";
import { users } from "../db/schema";

// Roles that get a code automatically when created (or given the role), and
// the only roles an admin may create one for. Comma-separated; default is
// applicant verifiers only.
export const REFERRAL_ROLES: string[] = (process.env.REFERRAL_ROLES || "applicant_verifier")
  .split(",")
  .map((r) => r.trim().toLowerCase())
  .filter(Boolean);

export function referralRoleAllowed(role: string | null | undefined): boolean {
  return REFERRAL_ROLES.includes(String(role ?? "").toLowerCase());
}

// No 0/O or 1/I/L: the code is read aloud and typed from posters.
const RANDOM_ALPHABET = "ABCDEFGHJKMNPQRSTUVWXYZ23456789";

function codePart(value: string | null | undefined, maxLength: number): string {
  return String(value ?? "")
    .normalize("NFD")
    .replace(/[̀-ͯ]/g, "") // é → e
    .replace(/\(.*?\)/g, "") // "abuja (fct)" → "abuja"
    .toUpperCase()
    .replace(/[^A-Z0-9]/g, "")
    .slice(0, maxLength);
}

function randomPart(length = 3): string {
  let out = "";
  for (let i = 0; i < length; i++) out += RANDOM_ALPHABET[crypto.randomInt(RANDOM_ALPHABET.length)];
  return out;
}

export function makeReferralCode(state: string | null | undefined, firstName: string | null | undefined): string {
  const parts = [codePart(state, 16), codePart(firstName, 16) || "USER", randomPart()].filter(Boolean);
  return parts.join("-");
}

// Gives the user a code if they don't have one yet, and returns their code.
// Never replaces an existing code. Returns null if no free code was found
// (five clashes in a row: practically impossible) or the user doesn't exist.
export async function ensureReferralCode(userId: string): Promise<string | null> {
  const [user] = await db
    .select({ referralCode: users.referralCode, firstName: users.firstName, assignedState: users.assignedState })
    .from(users)
    .where(eq(users.id, userId))
    .limit(1);
  if (!user) return null;
  if (user.referralCode) return user.referralCode;

  for (let attempt = 0; attempt < 5; attempt++) {
    const candidate = makeReferralCode(user.assignedState, user.firstName);
    try {
      const [updated] = await db
        .update(users)
        .set({ referralCode: candidate })
        .where(and(eq(users.id, userId), isNull(users.referralCode)))
        .returning({ referralCode: users.referralCode });
      if (updated) return updated.referralCode;

      // Someone else gave this user a code in the meantime: return theirs.
      const [current] = await db
        .select({ referralCode: users.referralCode })
        .from(users)
        .where(eq(users.id, userId))
        .limit(1);
      return current?.referralCode ?? null;
    } catch (err: any) {
      // 23505 = unique violation: the code is taken, try another.
      if (err?.code === "23505") continue;
      throw err;
    }
  }
  console.error(`[user-service] Could not find a free referral code for user ${userId}`);
  return null;
}
