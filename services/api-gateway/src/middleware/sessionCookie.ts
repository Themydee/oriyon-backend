import { Request, Response, NextFunction } from "express";

// ─────────────────────────────────────────────
// Website cookie sessions (CLAUDE.md: cookie sessions, Phase 1 E)
//
// auth-service sets oriyon_at (access token) and oriyon_rt (refresh token) as
// httpOnly cookies for the website. This middleware runs before every route:
//
// 1. Cookie → header. A request with no Authorization header but with
//    oriyon_at gets `Authorization: Bearer <cookie>`, so authenticate(),
//    enforceMfa(), and the services that read the header themselves (LMS,
//    events, workshops, /auth/verify) need no change. The token is still
//    verified as before; an expired one is still refused with 401.
//
// 2. CSRF check. A request that changes data and relies on a session cookie
//    (no Authorization header of its own) must come from an allowed origin:
//    the Origin header, or the Referer's origin when Origin is missing.
//    Otherwise 403 { code: "bad_origin" }. Requests with an Authorization
//    header (the shop app) are not affected: a cross-site page cannot set it.
//
// Keep the cookie names in step with auth-service src/utils/sessionCookies.ts.
// ─────────────────────────────────────────────

export const ACCESS_COOKIE = "oriyon_at";
export const REFRESH_COOKIE = "oriyon_rt";

const SAFE_METHODS = new Set(["GET", "HEAD", "OPTIONS"]);

function requestOrigin(req: Request): string | null {
  const origin = req.headers.origin;
  if (typeof origin === "string" && origin && origin !== "null") return origin.replace(/\/$/, "");
  const referer = req.headers.referer;
  if (typeof referer === "string" && referer) {
    try {
      return new URL(referer).origin;
    } catch {
      return null;
    }
  }
  return null;
}

export function sessionCookieBridge(isAllowedOrigin: (origin: string) => boolean) {
  return (req: Request, res: Response, next: NextFunction) => {
    const cookies = (req as Request & { cookies?: Record<string, string> }).cookies || {};
    const access = typeof cookies[ACCESS_COOKIE] === "string" ? cookies[ACCESS_COOKIE] : "";
    const refresh = typeof cookies[REFRESH_COOKIE] === "string" ? cookies[REFRESH_COOKIE] : "";
    const hasOwnHeader = typeof req.headers.authorization === "string" && req.headers.authorization.length > 0;

    if (!hasOwnHeader && (access || refresh) && !SAFE_METHODS.has(req.method)) {
      const origin = requestOrigin(req);
      if (!origin || !isAllowedOrigin(origin)) {
        return res.status(403).json({ error: "This request did not come from the Oriyon website.", code: "bad_origin" });
      }
    }

    if (!hasOwnHeader && access) {
      req.headers.authorization = `Bearer ${access}`;
    }
    next();
  };
}
