// src/utils/mfa.ts
//
// Two-step sign-in (2FA) with an authenticator app: time-based 6-digit codes
// (TOTP, RFC 6238: SHA-1, 30-second steps), as used by Google Authenticator,
// Microsoft Authenticator and others. Built on Node's crypto; no extra package.
//
// Config (environment):
//   MFA_REQUIRED_ROLES   comma-separated roles that must use 2FA.
//                        Unset: admin,sub_admin,applicant_verifier.
//                        "none": nobody (emergency switch; set the same value
//                        on the api-gateway, which enforces it on every request).
//   MFA_ENCRYPTION_KEY   32 random bytes, as 64 hex characters or base64.
//                        Encrypts the authenticator secrets stored in the
//                        database. Changing it makes every enrolled user set up
//                        2FA again (an admin resets them).

import crypto from "crypto";

export const MFA_ISSUER = "Oriyon International";
const STEP_SECONDS = 30;
const DIGITS = 6;
// Accept the code from one step either side, for phone clocks that drift.
const WINDOW = 1;

const DEFAULT_REQUIRED_ROLES = ["admin", "sub_admin", "applicant_verifier"];

function parseRoles(raw: string | undefined): Set<string> {
  if (raw === undefined || raw.trim() === "") return new Set(DEFAULT_REQUIRED_ROLES);
  if (raw.trim().toLowerCase() === "none") return new Set();
  return new Set(raw.split(",").map((r) => r.trim().toLowerCase()).filter(Boolean));
}

export const MFA_REQUIRED_ROLES = parseRoles(process.env.MFA_REQUIRED_ROLES);

export function mfaRequiredFor(role: string | null | undefined): boolean {
  return !!role && MFA_REQUIRED_ROLES.has(role.toLowerCase());
}

// ─────────────────────────────────────────────
// Encryption of stored secrets (AES-256-GCM)
// ─────────────────────────────────────────────

function loadKey(): Buffer | null {
  const raw = process.env.MFA_ENCRYPTION_KEY?.trim();
  if (!raw) return null;
  const key = /^[0-9a-fA-F]{64}$/.test(raw) ? Buffer.from(raw, "hex") : Buffer.from(raw, "base64");
  return key.length === 32 ? key : null;
}

const KEY = loadKey();

// False when 2FA can't work: sign-ins that need it are refused with 503
// (everyone else can still sign in).
export const MFA_CONFIGURED = KEY !== null;

if (!MFA_CONFIGURED && MFA_REQUIRED_ROLES.size > 0) {
  console.error(
    "[auth-service] MFA_ENCRYPTION_KEY is missing or not 32 bytes. Sign-in is refused for roles that require 2FA: " +
      Array.from(MFA_REQUIRED_ROLES).join(", ")
  );
}

// The user id is bound in as associated data, so a secret copied onto another
// user's row does not decrypt.
export function encryptSecret(secret: string, userId: string): string {
  if (!KEY) throw new Error("MFA_ENCRYPTION_KEY is not configured");
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv("aes-256-gcm", KEY, iv);
  cipher.setAAD(Buffer.from(userId));
  const ct = Buffer.concat([cipher.update(secret, "utf8"), cipher.final()]);
  return ["v1", iv.toString("base64"), cipher.getAuthTag().toString("base64"), ct.toString("base64")].join(":");
}

export function decryptSecret(stored: string, userId: string): string {
  if (!KEY) throw new Error("MFA_ENCRYPTION_KEY is not configured");
  const [version, iv, tag, ct] = stored.split(":");
  if (version !== "v1" || !iv || !tag || !ct) throw new Error("Unknown MFA secret format");
  const decipher = crypto.createDecipheriv("aes-256-gcm", KEY, Buffer.from(iv, "base64"));
  decipher.setAAD(Buffer.from(userId));
  decipher.setAuthTag(Buffer.from(tag, "base64"));
  return Buffer.concat([decipher.update(Buffer.from(ct, "base64")), decipher.final()]).toString("utf8");
}

// ─────────────────────────────────────────────
// TOTP
// ─────────────────────────────────────────────

const BASE32 = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";

function base32Encode(buf: Buffer): string {
  let bits = 0;
  let value = 0;
  let out = "";
  for (const byte of buf) {
    value = (value << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      out += BASE32[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
  }
  if (bits > 0) out += BASE32[(value << (5 - bits)) & 31];
  return out;
}

function base32Decode(input: string): Buffer {
  const clean = input.toUpperCase().replace(/=+$/, "").replace(/\s+/g, "");
  let bits = 0;
  let value = 0;
  const out: number[] = [];
  for (const ch of clean) {
    const idx = BASE32.indexOf(ch);
    if (idx === -1) throw new Error("Invalid base32 secret");
    value = (value << 5) | idx;
    bits += 5;
    if (bits >= 8) {
      out.push((value >>> (bits - 8)) & 255);
      bits -= 8;
    }
  }
  return Buffer.from(out);
}

// 160-bit secret, base32 (what authenticator apps expect).
export function generateSecret(): string {
  return base32Encode(crypto.randomBytes(20));
}

function hotp(key: Buffer, counter: number): string {
  const msg = Buffer.alloc(8);
  msg.writeBigUInt64BE(BigInt(counter));
  const hmac = crypto.createHmac("sha1", key).update(msg).digest();
  const offset = hmac[hmac.length - 1] & 0x0f;
  const bin = (hmac.readUInt32BE(offset) & 0x7fffffff) % 10 ** DIGITS;
  return bin.toString().padStart(DIGITS, "0");
}

export function currentStep(now = Date.now()): number {
  return Math.floor(now / 1000 / STEP_SECONDS);
}

// The time step the code matches, or null. The caller must refuse a step that
// is not newer than the user's last used step (stops a code being reused).
export function verifyTotp(secret: string, code: unknown, now = Date.now()): number | null {
  if (typeof code !== "string") return null;
  const clean = code.replace(/\s+/g, "");
  if (!/^\d{6}$/.test(clean)) return null;
  const key = base32Decode(secret);
  const step = currentStep(now);
  for (let delta = -WINDOW; delta <= WINDOW; delta++) {
    const candidate = Buffer.from(hotp(key, step + delta));
    if (crypto.timingSafeEqual(candidate, Buffer.from(clean))) return step + delta;
  }
  return null;
}

// What the QR code holds; authenticator apps read this.
export function otpauthUri(secret: string, accountEmail: string): string {
  const label = encodeURIComponent(`${MFA_ISSUER}:${accountEmail}`);
  const params = new URLSearchParams({
    secret,
    issuer: MFA_ISSUER,
    algorithm: "SHA1",
    digits: String(DIGITS),
    period: String(STEP_SECONDS),
  });
  return `otpauth://totp/${label}?${params.toString()}`;
}

// ─────────────────────────────────────────────
// Backup (recovery) codes
// ─────────────────────────────────────────────

// No 0/O, 1/I/L: easy to read out and type.
const RECOVERY_ALPHABET = "ABCDEFGHJKMNPQRSTUVWXYZ23456789";
export const RECOVERY_CODE_COUNT = 10;

export function generateRecoveryCodes(): string[] {
  const codes: string[] = [];
  for (let i = 0; i < RECOVERY_CODE_COUNT; i++) {
    let s = "";
    for (let j = 0; j < 10; j++) s += RECOVERY_ALPHABET[crypto.randomInt(RECOVERY_ALPHABET.length)];
    codes.push(`${s.slice(0, 5)}-${s.slice(5)}`);
  }
  return codes;
}

export function normalizeRecoveryCode(input: unknown): string | null {
  if (typeof input !== "string") return null;
  const clean = input.toUpperCase().replace(/[\s-]+/g, "");
  return /^[A-Z0-9]{10}$/.test(clean) ? clean : null;
}

// Stored hashed and bound to the user.
export function hashRecoveryCode(userId: string, normalized: string): string {
  return "sha256:" + crypto.createHash("sha256").update(`${userId}:${normalized}`).digest("hex");
}
