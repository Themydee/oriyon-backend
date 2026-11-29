import crypto from "crypto";

// ─────────────────────────────────────────────
// Stored token hashing
//
// Refresh, setup and reset tokens are stored as "sha256:<hex>" so a database
// leak does not hand out working tokens. The raw token only ever exists in the
// email / the client.
//
// Soft cutover: rows written before hashing was introduced hold the raw token,
// so lookups also accept an exact raw match. Those rows expire on their own
// (refresh: 7 days, setup: 7 days, reset: 1 hour), after which only hashed rows
// remain. Input that is itself in the stored "sha256:" form is refused, so a
// leaked hash cannot be replayed as a token.
// ─────────────────────────────────────────────

const PREFIX = "sha256:";

export function hashToken(raw: string): string {
  return PREFIX + crypto.createHash("sha256").update(raw).digest("hex");
}

// Values to match against the stored `token` column for a token a client sent.
// Empty when the input must be rejected outright.
export function tokenLookupValues(raw: unknown): string[] {
  if (typeof raw !== "string" || raw.length === 0 || raw.startsWith(PREFIX)) return [];
  return [hashToken(raw), raw];
}

export function generateOneTimeToken(): string {
  return crypto.randomBytes(32).toString("hex");
}
