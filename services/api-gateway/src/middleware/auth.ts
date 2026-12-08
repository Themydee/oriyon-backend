import { Request, Response, NextFunction } from "express";
import jwt from "jsonwebtoken";

// The single list of roles the platform issues in access tokens.
// Note: a "trainee" with an assigned cooperative location (state/LGA/zone) also
// passes requireRole("coordinator") — see requireRole below.
// applicant_verifier: reads shortlisted applicants in one state (/api/verification/*).
export const ROLES = ["trainee", "trainer", "lead_trainer", "coordinator", "admin", "sub_admin", "corper", "applicant_verifier"] as const;
export type Role = (typeof ROLES)[number];

interface JwtPayload {
  userId: string;
  email: string;
  role: Role;
  assignedState?: string | null;
  assignedLga?: string | null;
  assignedZone?: string | null;
  isCooperativeOnly?: boolean;
  // Set by auth-service only when the session passed two-step verification.
  mfa?: boolean;
}

declare global {
  namespace Express {
    interface Request {
      user?: JwtPayload;
    }
  }
}

export function authenticate(req: Request, res: Response, next: NextFunction) {
  const authHeader = req.headers.authorization;
  if (!authHeader?.startsWith("Bearer ")) {
    return res.status(401).json({ error: "Missing Authorization header" });
  }

  const token = authHeader.split(" ")[1];
  try {
    const payload = jwt.verify(token, process.env.JWT_SECRET!) as any;
    const resolvedUserId = (payload.userId || payload.id || payload.sub || "")?.toString();
    payload.userId = resolvedUserId;
    req.user = payload;
    req.headers["x-user-id"] = resolvedUserId;
    req.headers["x-user-email"] = (payload.email || "")?.toString();
    req.headers["x-user-role"] = (payload.role || "")?.toString();
    req.headers["x-user-assigned-state"] = (payload.assignedState || "")?.toString();
    req.headers["x-user-assigned-lga"] = (payload.assignedLga || "")?.toString();
    req.headers["x-user-assigned-zone"] = (payload.assignedZone || "")?.toString();
    req.headers["x-user-is-cooperative-only"] = payload.isCooperativeOnly ? "true" : "false";

    next();
  } catch {
    return res.status(401).json({ error: "Invalid or expired token" });
  }
}


export function requireRole(...roles: Role[]) {
  return (req: Request, res: Response, next: NextFunction) => {
    if (!req.user) {
      return res.status(401).json({ error: "Unauthorized" });
    }

    let userHasRole = roles.includes(req.user.role);

    // Support dual trainee-coordinator role (a trainee assigned a cooperative location behaves as coordinator too)
    if (!userHasRole && roles.includes("coordinator")) {
      const isTraineeCoordinator = (req.user.role === "trainee") &&
        (req.user.assignedLga || req.user.assignedState || req.user.assignedZone);
      if (isTraineeCoordinator) {
        userHasRole = true;
      }
    }

    if (!userHasRole) {
      return res.status(403).json({ error: "Forbidden — insufficient role" });
    }
    next();
  };
}

// Allows the request when the route's :param is the caller's own user id,
// otherwise falls back to requireRole(...roles).
export function requireSelfOrRole(param: string, ...roles: Role[]) {
  const roleCheck = requireRole(...roles);
  return (req: Request, res: Response, next: NextFunction) => {
    if (!req.user) {
      return res.status(401).json({ error: "Unauthorized" });
    }
    const target = req.params[param];
    if (target && req.user.userId && target === req.user.userId) {
      return next();
    }
    return roleCheck(req, res, next);
  };
}

export function optionalAuthenticate(req: Request, res: Response, next: NextFunction) {
  const authHeader = req.headers.authorization;
  if (!authHeader?.startsWith("Bearer ")) {
    return next();
  }

  const token = authHeader.split(" ")[1];
  try {
    const payload = jwt.verify(token, process.env.JWT_SECRET!) as JwtPayload;
    req.user = payload;
    req.headers["x-user-id"] = payload.userId;
    req.headers["x-user-email"] = payload.email;
    req.headers["x-user-role"] = payload.role;
    req.headers["x-user-assigned-state"] = payload.assignedState || "";
    req.headers["x-user-assigned-lga"] = payload.assignedLga || "";
    req.headers["x-user-assigned-zone"] = payload.assignedZone || "";
    req.headers["x-user-is-cooperative-only"] = payload.isCooperativeOnly ? "true" : "false";
  } catch {
    // Optional auth - let invalid tokens pass through as unauthenticated public requests
  }
  next();
}

// ─────────────────────────────────────────────
// Two-step verification (2FA)
//
// Roles in MFA_REQUIRED_ROLES must have signed in with 2FA: their access tokens
// carry mfa: true (auth-service routes/mfa.ts). Any other token for these roles
// is refused on every route, including routes that pass the token on to a
// service that checks it itself. Keep MFA_REQUIRED_ROLES the same as on
// auth-service. Unset: admin,sub_admin,applicant_verifier. "none": off.
// ─────────────────────────────────────────────
function parseMfaRoles(raw: string | undefined): Set<string> {
  if (raw === undefined || raw.trim() === "") return new Set(["admin", "sub_admin", "applicant_verifier"]);
  if (raw.trim().toLowerCase() === "none") return new Set();
  return new Set(raw.split(",").map((r) => r.trim().toLowerCase()).filter(Boolean));
}

const MFA_REQUIRED_ROLES = parseMfaRoles(process.env.MFA_REQUIRED_ROLES);

// Sign-in steps, and sign-out, work before the 2FA step is done.
const MFA_EXEMPT_PATHS = new Set([
  "/api/auth/login",
  "/api/auth/refresh",
  "/api/auth/logout",
  "/api/auth/set-password",
  "/api/auth/reset-password",
  "/api/auth/forgot-password",
  "/api/auth/resend-setup",
  "/api/auth/verify",
  "/api/auth/mfa/setup/start",
  "/api/auth/mfa/setup/confirm",
  "/api/auth/mfa/verify",
]);

export function enforceMfa(req: Request, res: Response, next: NextFunction) {
  if (MFA_REQUIRED_ROLES.size === 0) return next();
  const authHeader = req.headers.authorization;
  if (!authHeader?.startsWith("Bearer ")) return next();
  if (MFA_EXEMPT_PATHS.has(req.path)) return next();

  let payload: Partial<JwtPayload> | null = null;
  try {
    payload = jwt.verify(authHeader.split(" ")[1], process.env.JWT_SECRET!) as Partial<JwtPayload>;
  } catch {
    // Invalid or expired: left to authenticate / the service, as before.
    return next();
  }

  const role = String(payload?.role || "").toLowerCase();
  if (MFA_REQUIRED_ROLES.has(role) && payload?.mfa !== true) {
    return res.status(401).json({ error: "Please sign in again with two-step verification.", code: "mfa_required" });
  }
  next();
}
