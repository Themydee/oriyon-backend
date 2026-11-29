import { Request, Response, NextFunction } from "express";
import jwt from "jsonwebtoken";

// The single list of roles the platform issues in access tokens.
// Note: a "trainee" with an assigned cooperative location (state/LGA/zone) also
// passes requireRole("coordinator") — see requireRole below.
export const ROLES = ["trainee", "trainer", "lead_trainer", "coordinator", "admin", "sub_admin", "corper"] as const;
export type Role = (typeof ROLES)[number];

interface JwtPayload {
  userId: string;
  email: string;
  role: Role;
  assignedState?: string | null;
  assignedLga?: string | null;
  assignedZone?: string | null;
  isCooperativeOnly?: boolean;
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
