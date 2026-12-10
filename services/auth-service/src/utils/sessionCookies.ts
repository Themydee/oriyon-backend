// ─────────────────────────────────────────────
// Session cookies for the website (CLAUDE.md: cookie sessions, Phase 1 E)
//
// The website asks for cookies by sending `X-Session-Mode: cookie`. It then
// gets its tokens only as httpOnly cookies, never in the response body, so no
// browser script can read them. Clients that don't send the header (the shop
// app) keep getting tokens in the body, exactly as before.
//
//   oriyon_at  access token   path /          read by the gateway
//   oriyon_rt  refresh token  path /api/auth  sent only to refresh/logout
//
// Both cookies live 7 days. The access token inside oriyon_at still expires
// after 15 minutes (JWT exp): the cookie only lives longer so the website's
// middleware can tell that a session exists. Host-only (no Domain): the
// browser reaches the API through the website's same-origin /api rewrite.
//
// Keep the names in step with api-gateway src/middleware/sessionCookie.ts and
// the website's middleware.ts.
// ─────────────────────────────────────────────

import { Request, Response, CookieOptions } from "express";

export const ACCESS_COOKIE = "oriyon_at";
export const REFRESH_COOKIE = "oriyon_rt";
const REFRESH_COOKIE_PATH = "/api/auth";
const SESSION_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000; // matches the refresh token

// Secure unless COOKIE_SECURE=false (local http development).
function secure(): boolean {
  const flag = process.env.COOKIE_SECURE;
  if (flag === "true") return true;
  if (flag === "false") return false;
  return process.env.NODE_ENV === "production";
}

function baseOptions(path: string): CookieOptions {
  return { httpOnly: true, secure: secure(), sameSite: "lax", path };
}

export function wantsCookieSession(req: Request): boolean {
  return String(req.headers["x-session-mode"] || "").trim().toLowerCase() === "cookie";
}

export function readRefreshCookie(req: Request): string | undefined {
  const value = (req as Request & { cookies?: Record<string, string> }).cookies?.[REFRESH_COOKIE];
  return typeof value === "string" && value ? value : undefined;
}

export function setSessionCookies(res: Response, accessToken: string, refreshToken?: string) {
  res.cookie(ACCESS_COOKIE, accessToken, { ...baseOptions("/"), maxAge: SESSION_MAX_AGE_MS });
  if (refreshToken) {
    res.cookie(REFRESH_COOKIE, refreshToken, { ...baseOptions(REFRESH_COOKIE_PATH), maxAge: SESSION_MAX_AGE_MS });
  }
  res.set("Cache-Control", "no-store");
}

export function clearSessionCookies(res: Response) {
  res.clearCookie(ACCESS_COOKIE, baseOptions("/"));
  res.clearCookie(REFRESH_COOKIE, baseOptions(REFRESH_COOKIE_PATH));
}

// The body to send after a successful sign-in. In cookie mode the tokens go
// into cookies and are left out of the body; otherwise the body is unchanged.
export function sessionResponse<T extends { accessToken: string; refreshToken?: string }>(
  req: Request,
  res: Response,
  session: T,
): Omit<T, "accessToken" | "refreshToken"> | T {
  if (!wantsCookieSession(req)) return session;
  const { accessToken, refreshToken, ...rest } = session;
  setSessionCookies(res, accessToken, refreshToken);
  return rest;
}
