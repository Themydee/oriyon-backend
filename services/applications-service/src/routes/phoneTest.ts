// src/routes/phoneTest.ts
//
// Public side of the live phone test (utils/phoneTest.ts), used by the
// website's /check page. No sign-in: the code read out on the call is the
// only key, and these routes never return anything about the applicant.
//
//   POST /applications/phone-test/open     { code }  -> { token, deviceOptions, expiresAt }
//   POST /applications/phone-test/submit   { token, fullName, lga, device, word, confirmed }
//
// The verifier side (start a test, see the result) is in routes/verification.ts.

import { Router, Request, Response } from "express";
import { sql } from "drizzle-orm";
import { db } from "../index";
import { PHONE_TEST, codeSchema, hashToken, newFormToken, submitSchema } from "../utils/phoneTest";
import { isoUtc } from "../utils/verificationStatus";

const router = Router();

const BAD_CODE = "That code isn't right or has expired. Check the code with the person on the call.";
const EXPIRED_FORM = "This test has expired or was already sent. Ask the person on the call for a new code.";

function rowsOf(result: any): any[] {
  return (result?.rows ?? result ?? []) as any[];
}

router.post("/phone-test/open", async (req: Request, res: Response) => {
  const parsed = codeSchema.safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ error: BAD_CODE });

  const token = newFormToken();
  try {
    // Entering the code again (e.g. after a page reload) gives a new token and
    // the old one stops working.
    const [row] = rowsOf(await db.execute(sql`
      UPDATE verification_phone_tests
      SET open_token_hash = ${hashToken(token)}, opened_at = COALESCE(opened_at, now())
      WHERE id = (
        SELECT id FROM verification_phone_tests
        WHERE code = ${parsed.data.code}
          AND cancelled_at IS NULL AND submitted_at IS NULL AND expires_at > now()
        ORDER BY created_at DESC
        LIMIT 1
      )
      RETURNING ${isoUtc(sql`expires_at + make_interval(mins => ${PHONE_TEST.submitGraceMinutes}::int)`)} AS "expiresAt"
    `));
    if (!row) return res.status(404).json({ error: BAD_CODE });
    res.setHeader("Cache-Control", "no-store");
    return res.json({ token, deviceOptions: PHONE_TEST.deviceOptions, expiresAt: row.expiresAt });
  } catch (err: any) {
    console.error("[phone-test] open failed:", err?.message || err);
    return res.status(500).json({ error: "Something went wrong. Please try again." });
  }
});

router.post("/phone-test/submit", async (req: Request, res: Response) => {
  const parsed = submitSchema.safeParse(req.body);
  if (!parsed.success) {
    const field = parsed.error.issues[0]?.path[0];
    const messages: Record<string, string> = {
      fullName: "Please type your full name.",
      lga: "Please choose your LGA.",
      word: "Please type the word you were told.",
      confirmed: "Please tick the box to confirm your answers are true.",
    };
    return res.status(400).json({ error: messages[String(field)] || EXPIRED_FORM });
  }
  const b = parsed.data;
  if (!PHONE_TEST.deviceOptions.some((d) => d.id === b.device)) return res.status(400).json({ error: "Please choose what you are using." });

  const answers = { fullName: b.fullName, lga: b.lga, device: b.device, word: b.word };
  try {
    // Sending spends the code. A few minutes' grace after expiry for someone
    // who opened the form in time.
    const [row] = rowsOf(await db.execute(sql`
      UPDATE verification_phone_tests
      SET submitted_at = now(), answers = ${JSON.stringify(answers)}::text::jsonb
      WHERE open_token_hash = ${hashToken(b.token)}
        AND cancelled_at IS NULL AND submitted_at IS NULL
        AND expires_at + make_interval(mins => ${PHONE_TEST.submitGraceMinutes}::int) > now()
      RETURNING id
    `));
    if (!row) return res.status(410).json({ error: EXPIRED_FORM });
    return res.json({ ok: true });
  } catch (err: any) {
    console.error("[phone-test] submit failed:", err?.message || err);
    return res.status(500).json({ error: "Your answers could not be sent. Please try again." });
  }
});

export default router;
