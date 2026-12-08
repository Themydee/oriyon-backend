// src/utils/referral.ts
//
// Referral codes from /apply?ref=CODE. Stored in capitals so "test1" and
// "TEST1" count as one code. The frontend applies the same rule
// (app/apply/page.tsx); the server's check is the one that counts.

export const REFERRAL_CODE_PATTERN = /^[A-Z0-9_-]{1,64}$/;

// Returns the cleaned code, or null when it is missing or not a valid code.
// A bad code never blocks an application: the caller stores null instead.
export function normalizeReferralCode(input: unknown): string | null {
  if (typeof input !== "string") return null;
  const code = input.trim().toUpperCase();
  return REFERRAL_CODE_PATTERN.test(code) ? code : null;
}
