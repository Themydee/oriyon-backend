// ─────────────────────────────────────────────
// Email address checks for public forms (layers 1 and 3)
//
//   1. The domain must be able to receive mail: it has MX records, or —
//      as mail servers themselves fall back to — an A/AAAA record. A "null
//      MX" (RFC 7505) means the domain explicitly accepts no mail.
//   3. Disposable / throwaway domains are refused.
//
// A DNS lookup that fails for any reason other than "this domain or record
// does not exist" (timeout, server failure, no network) lets the address
// through and logs a warning: a network hiccup must never stop a real person
// from applying.
//
// Set EMAIL_DOMAIN_CHECK=off to skip the DNS step (local development or
// tests without network). The disposable check always runs.
//
// NOTE: an identical copy lives in notifications-service/src/utils/
// emailCheck.ts. Keep the two in step.
// ─────────────────────────────────────────────
import { promises as dns } from "dns";
import type { Response } from "express";
import { DISPOSABLE_EMAIL_DOMAINS } from "./disposableDomains";

export type EmailCheckResult =
  | { ok: true; email: string }
  | { ok: false; email: string; code: "EMAIL_INVALID" | "EMAIL_DISPOSABLE" | "EMAIL_UNDELIVERABLE"; message: string };

const LOOKUP_TIMEOUT_MS = 3000;
const CACHE_OK_MS = 60 * 60 * 1000; // a domain that receives mail: remember 1 hour
const CACHE_BAD_MS = 10 * 60 * 1000; // a domain that does not: re-check after 10 minutes
const domainCache = new Map<string, { canReceive: boolean; expires: number }>();

// DNS answers meaning "this name / record type does not exist"
const NOT_FOUND_CODES = new Set(["ENOTFOUND", "ENODATA", "NXDOMAIN"]);

function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(Object.assign(new Error("DNS lookup timed out"), { code: "ETIMEOUT" })), ms);
    promise.then(
      (value) => { clearTimeout(timer); resolve(value); },
      (err) => { clearTimeout(timer); reject(err); }
    );
  });
}

// true = can receive mail, false = cannot, null = could not tell (lookup failed)
async function lookup(fn: () => Promise<unknown[]>): Promise<boolean | null | "none"> {
  try {
    const records = await withTimeout(fn(), LOOKUP_TIMEOUT_MS);
    return records.length > 0 ? true : "none";
  } catch (err: any) {
    if (NOT_FOUND_CODES.has(err?.code)) return "none";
    return null;
  }
}

async function domainCanReceiveMail(domain: string): Promise<boolean | null> {
  const cached = domainCache.get(domain);
  if (cached && cached.expires > Date.now()) return cached.canReceive;

  // null at this point means "no MX records found — check the domain's address"
  let result: boolean | null = null;
  try {
    const mx = await withTimeout(dns.resolveMx(domain), LOOKUP_TIMEOUT_MS);
    const real = mx.filter((r) => r.exchange && r.exchange !== ".");
    if (real.length > 0) result = true;
    else if (mx.length > 0) result = false; // only "null MX" records: the domain refuses mail
  } catch (err: any) {
    if (!NOT_FOUND_CODES.has(err?.code)) {
      console.warn(`[emailCheck] MX lookup failed for ${domain} (${err?.code || err?.message}) — allowing`);
      return null;
    }
  }

  if (result === null) {
    // No MX records: mail servers fall back to the domain's own address.
    const [a, aaaa] = await Promise.all([lookup(() => dns.resolve4(domain)), lookup(() => dns.resolve6(domain))]);
    if (a === true || aaaa === true) result = true;
    else if (a === null || aaaa === null) {
      console.warn(`[emailCheck] address lookup failed for ${domain} — allowing`);
      return null;
    } else result = false;
  }

  domainCache.set(domain, { canReceive: result, expires: Date.now() + (result ? CACHE_OK_MS : CACHE_BAD_MS) });
  return result;
}

function isDisposable(domain: string): boolean {
  // Match the domain itself and any parent (e.g. "x.mailinator.com").
  const parts = domain.split(".");
  for (let i = 0; i < parts.length - 1; i++) {
    if (DISPOSABLE_EMAIL_DOMAINS.has(parts.slice(i).join("."))) return true;
  }
  return false;
}

export async function checkEmailAddress(raw: string): Promise<EmailCheckResult> {
  const email = String(raw ?? "").trim().toLowerCase();
  const at = email.lastIndexOf("@");
  const domain = at > 0 ? email.slice(at + 1).replace(/\.$/, "") : "";

  if (!email || email.length > 254 || at <= 0 || !domain.includes(".") || /\s/.test(email)) {
    return { ok: false, email, code: "EMAIL_INVALID", message: "Please enter a valid email address." };
  }

  if (isDisposable(domain)) {
    return {
      ok: false,
      email,
      code: "EMAIL_DISPOSABLE",
      message: "Please use a permanent email address. Temporary or disposable email addresses can't be used.",
    };
  }

  if ((process.env.EMAIL_DOMAIN_CHECK || "").toLowerCase() !== "off") {
    const canReceive = await domainCanReceiveMail(domain);
    if (canReceive === false) {
      return {
        ok: false,
        email,
        code: "EMAIL_UNDELIVERABLE",
        message: `The email domain "${domain}" can't receive email. Please check the address for typos.`,
      };
    }
  }

  return { ok: true, email };
}

// Express helper: sends a 400 and returns true when the address is refused.
// Usage:  if (await rejectBadEmail(res, data.email)) return;
export async function rejectBadEmail(res: Response, email: string, field = "email"): Promise<boolean> {
  const result = await checkEmailAddress(email);
  if (result.ok) return false;
  res.status(400).json({ error: result.message, field, code: result.code });
  return true;
}
