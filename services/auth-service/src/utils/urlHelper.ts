import { Request } from "express";

const DEFAULT_FRONTEND_URL = "https://oriyon.themydee.com";

function toOrigin(value: string): string | null {
  try {
    const url = new URL(value.trim());
    if (url.protocol !== "http:" && url.protocol !== "https:") return null;
    return `${url.protocol}//${url.host}`;
  } catch {
    return null;
  }
}

/**
 * Frontend origins that emailed links (setup, password reset) may point to:
 * FRONTEND_URL plus the comma-separated FRONTEND_URL_ALLOWLIST.
 */
function allowedFrontendOrigins(): { primary: string; all: Set<string> } {
  const primary = toOrigin(process.env.FRONTEND_URL || "") || DEFAULT_FRONTEND_URL;
  const all = new Set<string>([primary]);
  for (const entry of (process.env.FRONTEND_URL_ALLOWLIST || "").split(",")) {
    const origin = entry.trim() ? toOrigin(entry) : null;
    if (origin) all.add(origin);
  }
  return { primary, all };
}

/**
 * Returns the frontend URL to put in emailed links.
 *
 * The request's Origin / Referer is used only when it exactly matches an
 * allowed origin. Anything else falls back to FRONTEND_URL, so a forged
 * header can never make a setup or reset link point at another site.
 */
/**
 * Returns `candidate` (e.g. a baseUrl carried in an event payload) if it is an
 * allowed frontend origin, otherwise FRONTEND_URL.
 */
export function resolveFrontendUrl(candidate?: unknown): string {
  const { primary, all } = allowedFrontendOrigins();
  const origin = typeof candidate === "string" ? toOrigin(candidate) : null;
  return origin && all.has(origin) ? origin : primary;
}

export function getClientFrontendUrl(req?: Request): string {
  const { primary, all } = allowedFrontendOrigins();
  if (req) {
    for (const header of [req.headers.origin, req.headers.referer]) {
      if (typeof header !== "string") continue;
      const origin = toOrigin(header);
      if (origin && all.has(origin)) return origin;
    }
  }
  return primary;
}
