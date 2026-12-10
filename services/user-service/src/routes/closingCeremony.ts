// ─────────────────────────────────────────────
// Closing ceremony registration (14 December 2026)
//
//   GET  /closing-ceremony/members?q=        public — Cohort 1 name search
//   POST /closing-ceremony/registrations     public — register
//   GET  /closing-ceremony/admin/registrations[?format=csv]   admin, sub_admin
//
// Cohort 1 members prove membership by choosing their name from the search
// AND giving the phone number on their record. They are never eligible for
// Cohort 2. Everyone else gives name, phone and whether they would like to
// join Cohort 2; if their phone belongs to a Cohort 1 member they are still
// recorded as not eligible, and flagged for admins.
// ─────────────────────────────────────────────
import { Router, Request, Response } from "express";
import { and, desc, eq, inArray, sql } from "drizzle-orm";
import { z } from "zod";
import crypto from "crypto";
import { db } from "../index";
import { users, cohorts, cohortMembers, closingCeremonyRegistrations } from "../db/schema";

export const closingCeremonyRouter = Router();

const SEARCH_MIN_CHARS = 3;
const SEARCH_MAX_RESULTS = 5;
const ADMIN_ROLES = ["admin", "sub_admin"];

// Registration (and the Cohort 1 name search it needs) stops when the
// ceremony starts: Monday 14 December 2026, 10:00 WAT. Set
// CLOSING_CEREMONY_REGISTRATION_CLOSES_AT (ISO time) to move it.
const DEFAULT_CLOSES_AT = "2026-12-14T09:00:00.000Z";

export function closingCeremonyRegistrationOpen(now = Date.now()): boolean {
  const configured = process.env.CLOSING_CEREMONY_REGISTRATION_CLOSES_AT?.trim();
  let closesAt = Date.parse(configured || DEFAULT_CLOSES_AT);
  if (Number.isNaN(closesAt)) {
    console.warn("[closing-ceremony] CLOSING_CEREMONY_REGISTRATION_CLOSES_AT is not a valid date; using the default.");
    closesAt = Date.parse(DEFAULT_CLOSES_AT);
  }
  return now < closesAt;
}

const REGISTRATION_CLOSED = {
  error: "Registration for the EEWYLA Closing Ceremony is closed.",
  code: "registration_closed",
};

// Last 10 digits of a Nigerian mobile number, or null if it isn't one.
// Accepts 0803…, 803…, +234 803…, 234803…, with spaces or dashes.
export function normalisePhone(raw: unknown): string | null {
  let d = String(raw ?? "").replace(/\D/g, "");
  if (d.startsWith("234")) d = d.slice(3);
  if (d.startsWith("0")) d = d.slice(1);
  return /^[789]\d{9}$/.test(d) ? d : null;
}

const last10 = (raw: string | null | undefined) => {
  const d = String(raw ?? "").replace(/\D/g, "");
  return d.length >= 10 ? d.slice(-10) : "";
};

// Cohort 1, matched by name the same way as the admin scripts ("COHORT 1").
let cohort1IdCache: { id: string | null; at: number } | null = null;
async function getCohort1Id(): Promise<string | null> {
  if (cohort1IdCache && Date.now() - cohort1IdCache.at < 10 * 60 * 1000) return cohort1IdCache.id;
  const [row] = await db
    .select({ id: cohorts.id })
    .from(cohorts)
    .where(sql`${cohorts.name} ~* '\\mcohort\\s*1\\M'`)
    .orderBy(cohorts.createdAt)
    .limit(1);
  cohort1IdCache = { id: row?.id ?? null, at: Date.now() };
  return cohort1IdCache.id;
}

async function newReference(): Promise<string> {
  for (let i = 0; i < 5; i++) {
    const ref = `CC-${crypto.randomBytes(3).toString("hex").toUpperCase()}`;
    const [taken] = await db
      .select({ id: closingCeremonyRegistrations.id })
      .from(closingCeremonyRegistrations)
      .where(eq(closingCeremonyRegistrations.reference, ref))
      .limit(1);
    if (!taken) return ref;
  }
  throw new Error("Could not generate a unique reference");
}

// ── GET /closing-ceremony/members?q= ─────────────────────────────
// Names only (never email, phone or group), at most 5, Cohort 1 only.
closingCeremonyRouter.get("/members", async (req: Request, res: Response) => {
  // Once registration closes, the public name search closes with it.
  if (!closingCeremonyRegistrationOpen()) return res.json({ results: [], registrationOpen: false });

  const q = String(req.query.q ?? "").trim().replace(/\s+/g, " ").slice(0, 60);
  if (q.length < SEARCH_MIN_CHARS) return res.json({ results: [] });

  try {
    const cohort1Id = await getCohort1Id();
    if (!cohort1Id) return res.json({ results: [] });

    // Every word typed must appear somewhere in the full name.
    const words = q.toLowerCase().split(" ").filter(Boolean).slice(0, 5);
    const conditions = words.map((w) => {
      const pattern = `%${w.replace(/[\\%_]/g, (c) => "\\" + c)}%`;
      return sql`lower(${users.firstName} || ' ' || ${users.lastName}) LIKE ${pattern}`;
    });

    const rows = await db
      .select({ id: users.id, firstName: users.firstName, lastName: users.lastName })
      .from(cohortMembers)
      .innerJoin(users, eq(users.id, cohortMembers.userId))
      .where(and(eq(cohortMembers.cohortId, cohort1Id), ...conditions))
      .orderBy(users.firstName, users.lastName)
      .limit(SEARCH_MAX_RESULTS);

    const registered = new Set(
      rows.length
        ? (
            await db
              .select({ id: closingCeremonyRegistrations.memberUserId })
              .from(closingCeremonyRegistrations)
              .where(inArray(closingCeremonyRegistrations.memberUserId, rows.map((r) => r.id)))
          ).map((r) => r.id)
        : []
    );

    return res.json({
      results: rows.map((r) => ({
        id: r.id,
        name: `${r.firstName} ${r.lastName}`.replace(/\s+/g, " ").trim(),
        alreadyRegistered: registered.has(r.id),
      })),
    });
  } catch (err) {
    console.error("[closing-ceremony] member search error:", err);
    return res.status(500).json({ error: "Search is unavailable right now. Please try again." });
  }
});

// ── POST /closing-ceremony/registrations ─────────────────────────
const nameField = z
  .string()
  .trim()
  .min(2, "Please enter your full name.")
  .max(150, "Name is too long.")
  .regex(/^[\p{L}][\p{L}\s.'-]*$/u, "Please use letters only in your name.");

const registrationSchema = z.discriminatedUnion("isCohort1Member", [
  z.object({
    isCohort1Member: z.literal(true),
    memberId: z.string().uuid("Please choose your name from the list."),
    phone: z.string().max(30),
    consent: z.literal(true, { errorMap: () => ({ message: "Please tick the consent box." }) }),
    website: z.string().optional(), // honeypot
  }),
  z.object({
    isCohort1Member: z.literal(false),
    fullName: nameField,
    phone: z.string().max(30),
    willingCohort2: z.boolean({ required_error: "Please say whether you would like to join Cohort 2." }),
    consent: z.literal(true, { errorMap: () => ({ message: "Please tick the consent box." }) }),
    website: z.string().optional(), // honeypot
  }),
]);

closingCeremonyRouter.post("/registrations", async (req: Request, res: Response) => {
  if (!closingCeremonyRegistrationOpen()) return res.status(409).json(REGISTRATION_CLOSED);

  // Honeypot: real people never see or fill this field.
  if (typeof req.body?.website === "string" && req.body.website.trim() !== "") {
    return res.json({ success: true, reference: "CC-" + crypto.randomBytes(3).toString("hex").toUpperCase() });
  }

  const parsed = registrationSchema.safeParse(req.body);
  if (!parsed.success) {
    return res.status(400).json({ error: parsed.error.issues[0]?.message || "Please check your details." });
  }
  const data = parsed.data;

  const phone = normalisePhone(data.phone);
  if (!phone) {
    return res.status(400).json({ error: "Please enter a valid Nigerian phone number, e.g. 08031234567.", field: "phone" });
  }

  try {
    const cohort1Id = await getCohort1Id();
    if (!cohort1Id) return res.status(503).json({ error: "Registration is unavailable right now. Please try again later." });

    const [phoneTaken] = await db
      .select({ id: closingCeremonyRegistrations.id })
      .from(closingCeremonyRegistrations)
      .where(eq(closingCeremonyRegistrations.phone, phone))
      .limit(1);
    if (phoneTaken) {
      return res.status(409).json({ error: "This phone number is already registered for the closing ceremony.", field: "phone" });
    }

    let row: typeof closingCeremonyRegistrations.$inferInsert;

    if (data.isCohort1Member) {
      const [member] = await db
        .select({ id: users.id, firstName: users.firstName, lastName: users.lastName, phone: users.phone })
        .from(cohortMembers)
        .innerJoin(users, eq(users.id, cohortMembers.userId))
        .where(and(eq(cohortMembers.cohortId, cohort1Id), eq(users.id, data.memberId)))
        .limit(1);
      if (!member) {
        return res.status(400).json({ error: "Please choose your name from the Cohort 1 list.", field: "memberId" });
      }
      const [already] = await db
        .select({ id: closingCeremonyRegistrations.id })
        .from(closingCeremonyRegistrations)
        .where(eq(closingCeremonyRegistrations.memberUserId, member.id))
        .limit(1);
      if (already) {
        return res.status(409).json({ error: "This Cohort 1 member is already registered for the closing ceremony.", field: "memberId" });
      }
      if (!member.phone || last10(member.phone) !== phone) {
        return res.status(400).json({
          error:
            "This phone number doesn't match the one we have for this name. Use the number you registered with, or contact eewyla@oriyoninternational.com.",
          field: "phone",
        });
      }
      row = {
        reference: await newReference(),
        fullName: `${member.firstName} ${member.lastName}`.replace(/\s+/g, " ").trim(),
        phone,
        isCohort1Member: true,
        memberUserId: member.id,
        verified: true,
        willingCohort2: null,
        consentAt: new Date(),
      };
    } else {
      // Said "No": is this phone a Cohort 1 member's? Then they can't join Cohort 2.
      const cohort1Phones = await db
        .select({ id: users.id, phone: users.phone, firstName: users.firstName, lastName: users.lastName })
        .from(cohortMembers)
        .innerJoin(users, eq(users.id, cohortMembers.userId))
        .where(and(eq(cohortMembers.cohortId, cohort1Id), sql`${users.phone} IS NOT NULL`));
      const match = cohort1Phones.find((m) => last10(m.phone) === phone);
      row = {
        reference: await newReference(),
        fullName: data.fullName.replace(/\s+/g, " "),
        phone,
        isCohort1Member: false,
        verified: false,
        willingCohort2: match ? null : data.willingCohort2,
        flag: match
          ? `Answered "not a Cohort 1 member" but the phone belongs to Cohort 1 member ${match.firstName} ${match.lastName}`
          : null,
        consentAt: new Date(),
      };
    }

    const [saved] = await db.insert(closingCeremonyRegistrations).values(row).returning();
    const eligibleForCohort2 = !saved.isCohort1Member && saved.flag === null;
    return res.status(201).json({
      success: true,
      reference: saved.reference,
      fullName: saved.fullName,
      isCohort1Member: saved.isCohort1Member,
      verified: saved.verified,
      eligibleForCohort2,
      willingCohort2: saved.willingCohort2,
      notice: saved.flag
        ? "Our records show this phone number belongs to a Cohort 1 member, so Cohort 2 isn't available."
        : undefined,
    });
  } catch (err: any) {
    if (err?.code === "23505") {
      return res.status(409).json({ error: "You're already registered for the closing ceremony." });
    }
    console.error("[closing-ceremony] registration error:", err);
    return res.status(500).json({ error: "Registration failed. Please try again." });
  }
});

// ── GET /closing-ceremony/admin/registrations ─────────────────────
closingCeremonyRouter.get("/admin/registrations", async (req: Request, res: Response) => {
  const role = String(req.headers["x-user-role"] ?? "").trim().toLowerCase();
  if (!ADMIN_ROLES.includes(role)) return res.status(403).json({ error: "Forbidden — admin only" });

  try {
    const list = await db
      .select()
      .from(closingCeremonyRegistrations)
      .orderBy(desc(closingCeremonyRegistrations.createdAt));

    const totals = {
      registered: list.length,
      cohort1Verified: list.filter((r) => r.isCohort1Member && r.verified).length,
      nonMembers: list.filter((r) => !r.isCohort1Member).length,
      willingCohort2: list.filter((r) => r.willingCohort2 === true).length,
      flagged: list.filter((r) => r.flag).length,
    };

    if (req.query.format === "csv") {
      const esc = (v: unknown) => {
        const s = v === null || v === undefined ? "" : String(v);
        // Guard against spreadsheet formula injection and quote every field.
        const safe = /^[=+\-@]/.test(s) ? `'${s}` : s;
        return `"${safe.replace(/"/g, '""')}"`;
      };
      const header = ["Reference", "Full name", "Phone", "Cohort 1 member", "Verified", "Willing to join Cohort 2", "Flag", "Registered at"];
      const lines = list.map((r) =>
        [
          r.reference,
          r.fullName,
          "0" + r.phone,
          r.isCohort1Member ? "Yes" : "No",
          r.verified ? "Yes" : "No",
          r.willingCohort2 === null ? "Not eligible" : r.willingCohort2 ? "Yes" : "No",
          r.flag ?? "",
          r.createdAt.toISOString(),
        ].map(esc).join(",")
      );
      res.setHeader("Content-Type", "text/csv; charset=utf-8");
      res.setHeader("Content-Disposition", 'attachment; filename="closing-ceremony-registrations.csv"');
      return res.send([header.map(esc).join(","), ...lines].join("\n"));
    }

    return res.json({ totals, registrations: list });
  } catch (err) {
    console.error("[closing-ceremony] admin list error:", err);
    return res.status(500).json({ error: "Failed to load registrations" });
  }
});
