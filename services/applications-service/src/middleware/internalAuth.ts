import { Request, Response, NextFunction } from "express";
import crypto from "crypto";

// ─────────────────────────────────────────────
// Internal service authentication
//
// This service trusts the x-user-* identity headers set by the api-gateway.
// To make sure requests really came through the gateway (or another internal
// service), every request must carry x-internal-secret = INTERNAL_SERVICE_KEY.
//
// Rollout:
//   INTERNAL_AUTH_ENFORCE unset/false → requests without a valid secret are
//                                       logged but still allowed (warn-only)
//   INTERNAL_AUTH_ENFORCE=true        → such requests are rejected with 401
// ─────────────────────────────────────────────

const WARN_INTERVAL_MS = 60_000;
let warnedMissingKey = false;
let lastWarnAt = 0;
let suppressedWarnings = 0;

function safeEqual(a: string, b: string): boolean {
  const ab = Buffer.from(a);
  const bb = Buffer.from(b);
  return ab.length === bb.length && crypto.timingSafeEqual(ab, bb);
}

export function hasValidInternalSecret(req: Request): boolean {
  const key = process.env.INTERNAL_SERVICE_KEY;
  const provided = req.headers["x-internal-secret"];
  return Boolean(key && typeof provided === "string" && safeEqual(provided, key));
}

// Headers to attach to outbound calls to other internal services.
export function internalHeaders(): Record<string, string> {
  const key = process.env.INTERNAL_SERVICE_KEY;
  return key ? { "x-internal-secret": key } : {};
}

export function requireInternalSecret(serviceName: string) {
  return (req: Request, res: Response, next: NextFunction) => {
    if (req.path === "/health") return next();

    const key = process.env.INTERNAL_SERVICE_KEY;
    const enforce = process.env.INTERNAL_AUTH_ENFORCE === "true";

    if (!key) {
      if (enforce) {
        console.error(`[${serviceName}] INTERNAL_AUTH_ENFORCE=true but INTERNAL_SERVICE_KEY is not set — rejecting request.`);
        return res.status(503).json({ error: "Service unavailable" });
      }
      if (!warnedMissingKey) {
        warnedMissingKey = true;
        console.warn(`[${serviceName}] INTERNAL_SERVICE_KEY is not set — internal request checks are disabled.`);
      }
      return next();
    }

    if (hasValidInternalSecret(req)) return next();

    if (enforce) {
      return res.status(401).json({ error: "Unauthorized" });
    }

    const now = Date.now();
    if (now - lastWarnAt > WARN_INTERVAL_MS) {
      const extra = suppressedWarnings > 0 ? ` (+${suppressedWarnings} similar in the last minute)` : "";
      console.warn(
        `[${serviceName}] Request without a valid x-internal-secret: ${req.method} ${req.originalUrl}${extra}. ` +
          `Allowed because INTERNAL_AUTH_ENFORCE is off.`
      );
      lastWarnAt = now;
      suppressedWarnings = 0;
    } else {
      suppressedWarnings++;
    }
    next();
  };
}
