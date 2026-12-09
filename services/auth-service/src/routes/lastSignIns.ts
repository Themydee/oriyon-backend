// src/routes/lastSignIns.ts
//
// Last completed sign-in for a list of accounts, for other services' admin
// pages (user-service Cohort Review). Read-only. Not routed by the gateway.
//
//   POST /auth/internal/last-sign-ins   { userIds: uuid[] (1–1000) }
//     → { lastSignIns: { [userId]: ISO string | null } }
//
// Comes from auth_users.last_login_at, which completeSignIn and set-password
// update and which is never pruned (login_events is). Ids without an account
// are returned as null. Refreshing a session does not change it.
//
// Needs the internal secret (when INTERNAL_SERVICE_KEY is set) and the admin
// role header passed on by the calling service.

import { Router, Request, Response } from "express";
import { inArray } from "drizzle-orm";
import { z } from "zod";
import { db } from "../index";
import { authUsers } from "../db/schema";
import { hasValidInternalSecret } from "../middleware/internalAuth";

const router = Router();

const bodySchema = z.object({
  userIds: z.array(z.string().uuid()).min(1).max(1000),
});

router.post("/internal/last-sign-ins", async (req: Request, res: Response) => {
  if (process.env.INTERNAL_SERVICE_KEY && !hasValidInternalSecret(req)) {
    return res.status(401).json({ error: "Unauthorized" });
  }
  if (String(req.headers["x-user-role"] || "").toLowerCase() !== "admin") {
    return res.status(403).json({ error: "Forbidden — admin only" });
  }
  const parsed = bodySchema.safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ error: "userIds must be 1–1000 ids." });
  const userIds = Array.from(new Set(parsed.data.userIds));

  try {
    const rows = await db
      .select({ id: authUsers.id, lastLoginAt: authUsers.lastLoginAt })
      .from(authUsers)
      .where(inArray(authUsers.id, userIds));

    const lastSignIns: Record<string, string | null> = {};
    for (const id of userIds) lastSignIns[id] = null;
    for (const r of rows) lastSignIns[r.id] = r.lastLoginAt ? r.lastLoginAt.toISOString() : null;

    res.set("Cache-Control", "no-store");
    return res.json({ lastSignIns });
  } catch (err) {
    console.error("[auth] last-sign-ins error:", err);
    return res.status(500).json({ error: "Internal server error" });
  }
});

export default router;
