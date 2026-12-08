// src/routes/referrals.ts
//
//   POST /applications/referrals/click   public: the apply page reports that a
//                                         referral link was opened
//   GET  /applications/referrals/mine    the signed-in verifier's own numbers
//
// The admin counts (every code) are GET /applications/referrals/summary in
// routes/applications.ts. Both use utils/referralStats.ts.

import { Router, Request, Response } from "express";
import crypto from "crypto";
import { db } from "../index";
import { referralClicks } from "../db/schema";
import { normalizeReferralCode } from "../utils/referral";
import { referralStats, publicCommission } from "../utils/referralStats";
import { internalHeaders } from "../middleware/internalAuth";

const router = Router();

const USER_SERVICE_URL = (process.env.USER_SERVICE_URL || "http://localhost:3002").replace(/\/$/, "");

// Secret mixed into visitor hashes so they can't be reversed or matched with
// another system. Set REFERRAL_VISITOR_SALT to keep "unique visitors" exact
// across restarts; without it a random one is used until the next restart.
const VISITOR_SALT =
  process.env.REFERRAL_VISITOR_SALT && process.env.REFERRAL_VISITOR_SALT.length >= 16
    ? process.env.REFERRAL_VISITOR_SALT
    : (() => {
        console.warn(
          "[referrals] REFERRAL_VISITOR_SALT is not set (or shorter than 16 characters); unique-visitor counts restart with the service."
        );
        return crypto.randomBytes(32).toString("hex");
      })();

// The browser's random id (the website keeps one in localStorage). Anything
// else is ignored and the user agent is used instead.
const VISITOR_ID = /^[A-Za-z0-9-]{8,64}$/;

function lagosDay(now = new Date()): string {
  return new Date(now.getTime() + 60 * 60 * 1000).toISOString().slice(0, 10);
}

router.post("/referrals/click", async (req: Request, res: Response) => {
  // Always answers 204: the page doesn't wait on it or show anything.
  const code = normalizeReferralCode(req.body?.code);
  if (!code) return res.status(204).end();

  const rawVisitor = typeof req.body?.visitorId === "string" && VISITOR_ID.test(req.body.visitorId)
    ? req.body.visitorId
    : `ua:${String(req.headers["user-agent"] || "").slice(0, 300)}`;
  const visitorHash = crypto
    .createHmac("sha256", VISITOR_SALT)
    .update(`${lagosDay()}|${code}|${rawVisitor}`)
    .digest("hex");

  try {
    await db.insert(referralClicks).values({ code, visitorHash });
  } catch (err) {
    console.error("[referrals] click insert failed:", err);
  }
  return res.status(204).end();
});

// The caller's own code, from user-service (which owns it). Forwards the
// identity the gateway set, so user-service answers for this person only.
async function ownReferralCode(req: Request): Promise<{ ok: true; code: string | null } | { ok: false }> {
  const identity: Record<string, string> = {};
  for (const name of ["x-user-id", "x-user-email", "x-user-role"]) {
    const v = req.headers[name];
    if (typeof v === "string" && v) identity[name] = v;
  }
  try {
    const res = await fetch(`${USER_SERVICE_URL}/users/me/referral-code`, {
      headers: { ...identity, ...internalHeaders() },
      signal: AbortSignal.timeout(10_000),
    });
    if (!res.ok) {
      console.error(`[referrals] own code lookup returned ${res.status}`);
      return { ok: false };
    }
    const data = (await res.json()) as any;
    return { ok: true, code: normalizeReferralCode(data?.referralCode) };
  } catch (err) {
    console.error("[referrals] own code lookup failed:", err);
    return { ok: false };
  }
}

router.get("/referrals/mine", async (req: Request, res: Response) => {
  const own = await ownReferralCode(req);
  if (!own.ok) return res.status(502).json({ error: "Could not load your referral link. Try again shortly." });
  res.set("Cache-Control", "no-store");
  if (!own.code) return res.json({ code: null, stats: null, commission: publicCommission() });

  try {
    const [stats] = await referralStats({ from: null, to: null, codes: [own.code] });
    return res.json({
      code: own.code,
      stats: stats ?? {
        code: own.code,
        opens: 0,
        uniqueVisitors: 0,
        total: 0,
        byStatus: {},
        qualifying: 0,
        commissionAmount: 0,
      },
      commission: publicCommission(),
    });
  } catch (err) {
    console.error("[GET /applications/referrals/mine] error:", err);
    return res.status(500).json({ error: "Failed to load your referral numbers" });
  }
});

export default router;
