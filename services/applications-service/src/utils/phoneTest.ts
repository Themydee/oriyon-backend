// src/utils/phoneTest.ts
//
// The live phone test on verification calls (call script question 11).
//
//   1. The verifier starts a test for one applicant: a 6-digit code and a
//      random word, valid for a few minutes (config/phone-test.json).
//   2. The applicant opens /check on their phone and types the code. The page
//      gets a one-time form token; it learns nothing about the applicant.
//   3. The applicant types their name, picks their LGA and device, types the
//      word the verifier reads out, and sends the form.
//   4. The verifier's call form shows the answers and whether they match.
//
// Codes are short-lived and single-use: starting a new test cancels the
// applicant's previous one, and a sent form spends the code. Only a SHA-256
// hash of the form token is stored.

import crypto from "crypto";
import { z } from "zod";
import configFile from "../config/phone-test.json";

const configSchema = z.object({
  version: z.string().min(1),
  codeLength: z.number().int().min(4).max(8),
  expiresMinutes: z.number().int().min(2).max(60),
  submitGraceMinutes: z.number().int().min(0).max(30),
  words: z.array(z.string().regex(/^[A-Z]{3,12}$/)).min(3),
  deviceOptions: z.array(z.object({ id: z.string().regex(/^[a-z_]{1,20}$/), label: z.string().min(1) })).min(1),
});

export const PHONE_TEST = (() => {
  const parsed = configSchema.safeParse(configFile);
  if (!parsed.success) throw new Error(`[phone-test] config/phone-test.json is invalid: ${parsed.error.message}`);
  return parsed.data;
})();

export function newCode(): string {
  const max = 10 ** PHONE_TEST.codeLength;
  return String(crypto.randomInt(0, max)).padStart(PHONE_TEST.codeLength, "0");
}

export function randomWord(): string {
  return PHONE_TEST.words[crypto.randomInt(0, PHONE_TEST.words.length)];
}

export function newFormToken(): string {
  return crypto.randomBytes(24).toString("base64url");
}

export function hashToken(token: string): string {
  return crypto.createHash("sha256").update(token).digest("hex");
}

export const codeSchema = z.object({ code: z.string().trim().regex(/^\d{4,8}$/) });

export const submitSchema = z.object({
  token: z.string().min(20).max(100),
  fullName: z.string().trim().min(2).max(120),
  lga: z.string().trim().min(1).max(100),
  device: z.string().trim().max(20),
  word: z.string().trim().min(1).max(30),
  confirmed: z.literal(true),
});

export type PhoneTestAnswers = { fullName: string; lga: string; device: string; word: string };

// Lower-case letters only, split into words: "Aisha  Bello-Musa" -> ["aisha", "bello", "musa"].
function nameWords(s: string | null | undefined): string[] {
  return String(s ?? "")
    .toLowerCase()
    .normalize("NFD")
    .replace(/[̀-ͯ]/g, "")
    .split(/[^a-z]+/)
    .filter(Boolean);
}

function squash(s: string | null | undefined): string {
  return String(s ?? "").toLowerCase().replace(/[^a-z0-9]/g, "");
}

// What the verifier sees next to the answers. Null means "can't tell" (e.g. no
// LGA on the application).
export function compareAnswers(
  answers: PhoneTestAnswers,
  applicant: { firstName: string | null; lastName: string | null; lga: string | null },
  word: string
) {
  const typed = new Set(nameWords(answers.fullName));
  const first = nameWords(applicant.firstName);
  const last = nameWords(applicant.lastName);
  const nameMatches = first.length > 0 && last.length > 0 ? [...first, ...last].every((w) => typed.has(w)) : null;

  const lgaKey = squash(applicant.lga);
  const lgaMatches = lgaKey ? squash(answers.lga) === lgaKey : null;

  return {
    nameMatches,
    lgaMatches,
    wordMatches: squash(answers.word) === squash(word),
  };
}
