import crypto from "crypto";

import { Router, Request, Response } from "express";
import { eq, count, and, sql, or, isNull, desc, ilike } from "drizzle-orm";
import { z } from "zod";
import axios from "axios";
import { db } from "../index";
import { cooperativeMembers, applications, cooperatives, cooperativePayments, payments, announcements } from "../db/schema";
import { publishEvent } from "../rabbitmq";
import { MOCK_PAYMENTS_ALLOWED } from "../utils/env";
import { rejectBadEmail } from "../utils/emailCheck";

const router = Router();

// ─────────────────────────────────────────────
// Caller scope — who may see which cooperative members
//
// The gateway verifies the JWT and forwards the caller's role and assignment as
// x-user-* headers. Every member route resolves the scope here, and it fails
// closed: a caller without a recognised role and assignment gets 403, never the
// unfiltered list.
//
//   admin, sub_admin                       → every member
//   coordinator, or trainee with an
//   assignment (the gateway lets such a
//   trainee through requireRole("coordinator")) → members in the assigned
//                                            LGA, else state, else zone
//   anything else, or no assignment        → null (caller answers 403)
// ─────────────────────────────────────────────
type CallerScope =
  | { kind: "all" }
  | { kind: "lga"; lga: string }
  | { kind: "state"; state: string }
  | { kind: "zone"; zone: string };

const NO_SCOPE_ERROR = "Forbidden — no cooperative area is assigned to your account";
const OUT_OF_SCOPE_ERROR = "Forbidden — member is outside your assigned area";

function userHeader(req: Request, name: string): string {
  const value = req.headers[name];
  return typeof value === "string" ? value.trim() : "";
}

function resolveScope(req: Request): CallerScope | null {
  const role = userHeader(req, "x-user-role");
  if (role === "admin" || role === "sub_admin") return { kind: "all" };

  if (role === "coordinator" || role === "trainee") {
    const lga = userHeader(req, "x-user-assigned-lga");
    const state = userHeader(req, "x-user-assigned-state");
    const zone = userHeader(req, "x-user-assigned-zone");
    if (lga) return { kind: "lga", lga };
    if (state) return { kind: "state", state };
    if (zone) return { kind: "zone", zone };
  }
  return null;
}

// SQL condition for list and count queries. State and zone live on the
// cooperative, so those queries must leftJoin `cooperatives`.
function scopeCondition(scope: CallerScope) {
  switch (scope.kind) {
    case "all":
      return undefined;
    case "lga":
      return eq(cooperativeMembers.lga, scope.lga);
    case "state":
      return eq(cooperatives.state, scope.state);
    case "zone":
      return eq(cooperatives.zone, scope.zone);
  }
}

// Check for single-member routes (detail, update, delete).
async function memberInScope(
  scope: CallerScope,
  member: { lga: string | null; cooperativeId: string | null }
): Promise<boolean> {
  if (scope.kind === "all") return true;
  if (scope.kind === "lga") return member.lga === scope.lga;
  if (!member.cooperativeId) return false;

  const [coop] = await db
    .select({ state: cooperatives.state, zone: cooperatives.zone })
    .from(cooperatives)
    .where(eq(cooperatives.id, member.cooperativeId))
    .limit(1);
  if (!coop) return false;
  return scope.kind === "state" ? coop.state === scope.state : coop.zone === scope.zone;
}

// ─────────────────────────────────────────────
// GET /cooperative/check-status?identifier=<email | phone | member code>
// Public (rate-limited at the gateway) — lets an applicant resume a saved
// cooperative registration and pay. Returns no personal details: only
// whether a record exists, its id (needed to start payment) and payment status.
// ─────────────────────────────────────────────
router.get("/check-status", async (req: Request, res: Response) => {
  const identifier = String(req.query.identifier ?? "").trim();
  if (!identifier || identifier.length > 255) {
    return res.status(400).json({ error: "Enter the phone number or email you registered with." });
  }

  try {
    let condition;
    if (identifier.includes("@")) {
      condition = sql`LOWER(${cooperativeMembers.email}) = ${identifier.toLowerCase()}`;
    } else {
      const digits = identifier.replace(/\D/g, "");
      // Compare the last 10 digits so 0803…, 234803… and +234 803… all match.
      const tail = digits.slice(-10);
      if (tail.length === 10) {
        condition = or(
          sql`RIGHT(REGEXP_REPLACE(${cooperativeMembers.phone}, '[^0-9]', '', 'g'), 10) = ${tail}`,
          sql`LOWER(${cooperativeMembers.memberId}) = ${identifier.toLowerCase()}`,
        );
      } else {
        condition = sql`LOWER(${cooperativeMembers.memberId}) = ${identifier.toLowerCase()}`;
      }
    }

    const [member] = await db
      .select({
        id: cooperativeMembers.id,
        registrationFeePaid: cooperativeMembers.registrationFeePaid,
        cooperativeId: cooperativeMembers.cooperativeId,
      })
      .from(cooperativeMembers)
      .where(condition)
      .orderBy(desc(cooperativeMembers.joinedAt))
      .limit(1);

    if (!member) {
      return res.json({ found: false });
    }

    const paid = member.registrationFeePaid === "YES";
    let whatsappLink: string | null = null;
    if (paid && member.cooperativeId) {
      const [coop] = await db
        .select({ whatsappLink: cooperatives.whatsappLink })
        .from(cooperatives)
        .where(eq(cooperatives.id, member.cooperativeId))
        .limit(1);
      whatsappLink = coop?.whatsappLink ?? null;
    }

    return res.json({
      found: true,
      memberId: member.id,
      paymentStatus: paid ? "PAID" : "PENDING",
      whatsappLink,
    });
  } catch (err) {
    console.error("[cooperative] check-status error:", err);
    return res.status(500).json({ error: "Internal server error" });
  }
});

// ─────────────────────────────────────────────
// GET /cooperative
// Public — list all cooperatives (or dynamic list)
// ─────────────────────────────────────────────
router.get("/", async (_req: Request, res: Response) => {
  try {
    const list = await db
      .select({
        id: cooperatives.id,
        name: cooperatives.name,
        state: cooperatives.state,
        description: cooperatives.description,
        locationId: cooperatives.locationId,
        regionId: cooperatives.regionId,
        zone: cooperatives.zone,
        lga: cooperatives.lga,
        isActive: cooperatives.isActive,
        whatsappLink: cooperatives.whatsappLink,
        registrationFee: cooperatives.registrationFee,
        registrationStatus: cooperatives.registrationStatus,
        createdAt: cooperatives.createdAt,
        updatedAt: cooperatives.updatedAt,
        memberCount: count(cooperativeMembers.id),
      })
      .from(cooperatives)
      .leftJoin(cooperativeMembers, eq(cooperatives.id, cooperativeMembers.cooperativeId))
      .groupBy(cooperatives.id)
      .orderBy(cooperatives.name);
    return res.json(list);
  } catch (err) {
    console.error("[cooperative] fetch cooperatives error:", err);
    return res.status(500).json({ error: "Failed to fetch cooperatives list" });
  }
});

// ─────────────────────────────────────────────
// POST /cooperative
// Admin only — create a new cooperative
// ─────────────────────────────────────────────
router.post("/", async (req: Request, res: Response) => {
  const schema = z.object({
    name: z.string().trim().min(1, "Name is required"),
    state: z.string().min(1, "State is required"),
    description: z.string().optional().nullable(),
    locationId: z.string().optional().nullable(),
    regionId: z.string().optional().nullable(),
    zone: z.string().optional().nullable(),
    lga: z.string().optional().nullable(),
    isActive: z.boolean().optional().default(true),
    whatsappLink: z.string().optional().nullable(),
    registrationFee: z.number().optional().nullable(),
    monthlyContribution: z.number().optional().nullable(),
    registrationStatus: z.enum(["formal", "pending"]).optional().default("formal"),
  });

  const parsed = schema.safeParse(req.body);
  if (!parsed.success) {
    return res.status(400).json({ error: parsed.error.flatten() });
  }

  try {
    const existingCoop = await db
      .select({ id: cooperatives.id })
      .from(cooperatives)
      .where(sql`LOWER(${cooperatives.name}) = ${parsed.data.name.toLowerCase()}`)
      .limit(1);

    if (existingCoop.length > 0) {
      return res.status(409).json({ error: "A cooperative with this name already exists" });
    }

    const [newCoop] = await db
      .insert(cooperatives)
      .values(parsed.data)
      .returning();

    return res.status(201).json(newCoop);
  } catch (err: any) {
    console.error("[cooperative] create error:", err);
    if (err.code === "23505") { // unique violation code in PG
      return res.status(409).json({ error: "A cooperative with this name already exists" });
    }
    return res.status(500).json({ error: "Failed to create cooperative" });
  }
});

// ─────────────────────────────────────────────
// DELETE /cooperative/:id
// Admin only — delete a cooperative
// ─────────────────────────────────────────────
router.delete("/:id", async (req: Request, res: Response) => {
  try {
    // Check if there are members assigned to it first
    const [memberCount] = await db
      .select({ count: count() })
      .from(cooperativeMembers)
      .where(eq(cooperativeMembers.cooperativeId, req.params.id));

    if (Number(memberCount.count) > 0) {
      return res.status(400).json({
        error: "Cannot delete this cooperative because it has registered members associated with it.",
      });
    }

    const [deleted] = await db
      .delete(cooperatives)
      .where(eq(cooperatives.id, req.params.id))
      .returning();

    if (!deleted) {
      return res.status(404).json({ error: "Cooperative not found" });
    }

    return res.json({ message: "Cooperative deleted successfully", deleted });
  } catch (err) {
    console.error("[cooperative] delete error:", err);
    return res.status(500).json({ error: "Failed to delete cooperative" });
  }
});

// ─────────────────────────────────────────────
// POST /cooperative/payment/initialize
// Initialize transaction with Paystack
// ─────────────────────────────────────────────
router.post("/payment/initialize", async (req: Request, res: Response) => {
  const schema = z.object({
    memberId: z.string().uuid("Invalid Member ID"),
    paymentType: z.enum(["registration", "contribution"]).optional().default("registration"),
  });

  const parsed = schema.safeParse(req.body);
  if (!parsed.success) {
    return res.status(400).json({ error: parsed.error.flatten() });
  }

  const { memberId, paymentType } = parsed.data;

  try {
    const [member] = await db
      .select()
      .from(cooperativeMembers)
      .where(eq(cooperativeMembers.id, memberId))
      .limit(1);

    if (!member) {
      return res.status(404).json({ error: "Member not found" });
    }

    if (!member.cooperativeId) {
      return res.status(400).json({ error: "Member is not linked to any cooperative" });
    }

    if (paymentType !== "contribution" && member.registrationFeePaid === "YES") {
      return res.status(400).json({ error: "Registration fee for this member has already been paid and confirmed." });
    }

    let feeAmount = 2000;
    let reference = "";
    const randSuffix = crypto.randomBytes(4).toString("hex").toUpperCase();

    if (paymentType === "contribution") {
      let contribAmount = 2000;
      const [coop] = await db
        .select()
        .from(cooperatives)
        .where(eq(cooperatives.id, member.cooperativeId))
        .limit(1);

      if (coop && coop.monthlyContribution !== null && coop.monthlyContribution !== undefined) {
        contribAmount = coop.monthlyContribution;
      } else if (member.monthlyContributionAmount) {
        const parsedAmount = parseInt(member.monthlyContributionAmount.replace(/[^0-9]/g, ""), 10);
        if (!isNaN(parsedAmount) && parsedAmount > 0) {
          contribAmount = parsedAmount;
        }
      }
      feeAmount = contribAmount;
      reference = `COOP-CONTRIB-${memberId.slice(0, 8)}-${Date.now()}-${randSuffix}`;
    } else {
      const [coop] = await db
        .select()
        .from(cooperatives)
        .where(eq(cooperatives.id, member.cooperativeId))
        .limit(1);
      feeAmount = coop?.registrationFee || 2000;
      reference = `COOP-PAY-${memberId.slice(0, 8)}-${Date.now()}-${randSuffix}`;
    }

    const paystackAmount = feeAmount * 100; // in kobo

    // Log the transaction in cooperativePayments
    await db.insert(cooperativePayments).values({
      memberId: member.id,
      amount: paystackAmount,
      currency: "NGN",
      reference,
      status: "pending",
    });

    // Record attempt in master payments registry
    await db
      .insert(payments)
      .values({
        reference,
        category: paymentType === "contribution" ? "cooperative_contribution" : "cooperative_registration_fee",
        businessEntityId: member.id,
        amountKobo: paystackAmount,
        currency: "NGN",
        customerEmail: member.email || "member@oriyoninternational.com",
        status: "pending",
        provider: "paystack",
      })
      .onConflictDoNothing();

    const secretKey = process.env.PAYSTACK_SECRET_KEY || "";

    if (!secretKey) {
      if (!MOCK_PAYMENTS_ALLOWED) {
        console.error("[cooperative initialize] Missing PAYSTACK_SECRET_KEY configuration.");
        return res.status(503).json({ error: "Payment gateway is unavailable. Please try again later." });
      }
      console.log("[Mock Paystack] Bypassing initialization call...");
      return res.json({
        authorization_url: `${process.env.FRONTEND_URL || "http://localhost:3000"}/cooperative/payment-callback?reference=${reference}`,
        reference,
        amount: feeAmount,
      });
    }

    const paystackResponse = await axios.post(
      "https://api.paystack.co/transaction/initialize",
      {
        email: member.email || "support@oriyoninternational.com",
        amount: paystackAmount,
        reference,
        callback_url: `${process.env.FRONTEND_URL || "http://localhost:3000"}/cooperative/payment-callback`,
      },
      {
        headers: {
          Authorization: `Bearer ${secretKey}`,
          "Content-Type": "application/json",
        },
      }
    );

    return res.json({
      authorization_url: paystackResponse.data.data.authorization_url,
      reference,
      amount: feeAmount,
    });
  } catch (error: any) {
    console.error("Payment initialization error:", error.response?.data || error.message);
    return res.status(500).json({ error: "Failed to initialize payment with transaction provider" });
  }
});

// ─────────────────────────────────────────────
// POST /cooperative/payment/verify
// Verify payment and fetch WhatsApp link
// ─────────────────────────────────────────────
router.post("/payment/verify", async (req: Request, res: Response) => {
  const schema = z.object({
    reference: z.string().min(1, "Reference is required"),
  });

  const parsed = schema.safeParse(req.body);
  if (!parsed.success) {
    return res.status(400).json({ error: parsed.error.flatten() });
  }

  const { reference } = parsed.data;

  try {
    const [payment] = await db
      .select()
      .from(cooperativePayments)
      .where(eq(cooperativePayments.reference, reference))
      .limit(1);

    if (!payment) {
      return res.status(404).json({ error: "Payment record not found" });
    }

    const [member] = await db
      .select()
      .from(cooperativeMembers)
      .where(eq(cooperativeMembers.id, payment.memberId))
      .limit(1);

    if (!member || !member.cooperativeId) {
      return res.status(400).json({ error: "Member details invalid or missing cooperative ID" });
    }

    if (payment.status === "success") {
      const [coop] = await db
        .select()
        .from(cooperatives)
        .where(eq(cooperatives.id, member.cooperativeId))
        .limit(1);

      return res.json({
        status: "success",
        whatsappLink: coop?.whatsappLink || "https://chat.whatsapp.com/default-placeholder-link",
      });
    }

    const secretKey = process.env.PAYSTACK_SECRET_KEY;
    if (!secretKey) {
      console.error("[cooperative verify] Missing PAYSTACK_SECRET_KEY configuration.");
      return res.status(500).json({ error: "Payment verification configuration error." });
    }

    // Call Paystack verification endpoint
    let data: any;
    try {
      const paystackResponse = await axios.get(
        `https://api.paystack.co/transaction/verify/${reference}`,
        {
          headers: {
            Authorization: `Bearer ${secretKey}`,
          },
          timeout: 8000,
        }
      );
      data = paystackResponse.data?.data;
    } catch (apiErr: any) {
      console.error("[cooperative verify] Paystack verification error:", apiErr.response?.data || apiErr.message);
      return res.status(400).json({ error: "Failed to verify transaction with payment provider." });
    }

    if (data && data.status === "success") {
      // Validate expected amount in kobo
      if (Number(data.amount) !== Number(payment.amount)) {
        console.error(
          `[SECURITY ALERT] Cooperative payment amount mismatch for ref ${reference}: Expected ${payment.amount}, got ${data.amount}`
        );
        return res.status(400).json({ error: "Payment verification failed: Amount mismatch." });
      }

      // Validate currency
      if (data.currency?.toUpperCase() !== payment.currency.toUpperCase()) {
        console.error(
          `[SECURITY ALERT] Cooperative payment currency mismatch for ref ${reference}: Expected ${payment.currency}, got ${data.currency}`
        );
        return res.status(400).json({ error: "Payment verification failed: Currency mismatch." });
      }

      // Detect duplicate successful payment for registration fee
      if (reference.startsWith("COOP-PAY-") && member.registrationFeePaid === "YES") {
        console.warn(
          `[DUPLICATE PAYMENT ALERT] Member ${member.id} already paid registration fee! Second payment ${reference} verified.`
        );

        await db
          .update(cooperativePayments)
          .set({
            status: "success",
            metadata: { ...data, duplicateChargeDetected: true },
            updatedAt: new Date(),
          })
          .where(eq(cooperativePayments.id, payment.id));

        await db
          .insert(payments)
          .values({
            reference,
            category: "cooperative_registration_fee",
            businessEntityId: member.id,
            amountKobo: payment.amount,
            currency: payment.currency,
            customerEmail: member.email || "member@oriyoninternational.com",
            status: "duplicate_paid_review",
            provider: "paystack",
            paystackTransactionId: String(data.id),
            metadata: { ...data, duplicateChargeDetected: true },
            verifiedAt: new Date(),
            paidAt: new Date(data.paid_at || Date.now()),
          })
          .onConflictDoUpdate({
            target: payments.reference,
            set: {
              status: "duplicate_paid_review",
              paystackTransactionId: String(data.id),
              metadata: { ...data, duplicateChargeDetected: true },
              verifiedAt: new Date(),
              updatedAt: new Date(),
            },
          });

        const [coop] = await db
          .select()
          .from(cooperatives)
          .where(eq(cooperatives.id, member.cooperativeId))
          .limit(1);

        return res.json({
          status: "success",
          duplicateDetected: true,
          message: "Payment verified. Note: Registration fee was already active on your account.",
          whatsappLink: coop?.whatsappLink || "https://chat.whatsapp.com/default-placeholder-link",
        });
      }
      // 1. Update payment status in db
      await db
        .update(cooperativePayments)
        .set({
          status: "success",
          metadata: data,
          updatedAt: new Date(),
        })
        .where(eq(cooperativePayments.id, payment.id));

      if (reference.startsWith("COOP-PAY-")) {
        // 2. Update registration status in cooperativeMembers table
        await db
          .update(cooperativeMembers)
          .set({
            registrationFeePaid: "YES", // Match the varchar representation ("YES") in DB
            updatedAt: new Date(),
          })
          .where(eq(cooperativeMembers.id, payment.memberId));

        // Publish event so user-service can auto-provision account if cooperative-only
        await publishEvent("cooperative.payment_verified", {
          memberId: member.id,
          email: member.email,
          firstName: member.firstName,
          lastName: member.lastName,
          phone: member.phone,
          lga: member.lga,
        });
      }

      // 3. Fetch linked WhatsApp group link
      const [coop] = await db
        .select()
        .from(cooperatives)
        .where(eq(cooperatives.id, member.cooperativeId))
        .limit(1);

      // Sync to unified payments master table
      await db
        .insert(payments)
        .values({
          reference,
          category: reference.startsWith("COOP-CONTRIB-") ? "cooperative_contribution" : "cooperative_registration_fee",
          businessEntityId: member.id,
          amountKobo: payment.amount,
          currency: payment.currency,
          customerEmail: member.email || "member@oriyoninternational.com",
          status: "success",
          provider: "paystack",
          paystackTransactionId: String(data.id),
          metadata: data,
          verifiedAt: new Date(),
          paidAt: new Date(data.paid_at || Date.now()),
        })
        .onConflictDoUpdate({
          target: payments.reference,
          set: {
            status: "success",
            paystackTransactionId: String(data.id),
            metadata: data,
            verifiedAt: new Date(),
            paidAt: new Date(data.paid_at || Date.now()),
            updatedAt: new Date(),
          },
        });

      return res.json({
        status: "success",
        whatsappLink: coop?.whatsappLink || "https://chat.whatsapp.com/default-placeholder-link",
      });
    } else {
      // Update as failed if paystack reports it failed
      if (data.status === "failed") {
        await db
          .update(cooperativePayments)
          .set({
            status: "failed",
            metadata: data,
            updatedAt: new Date(),
          })
          .where(eq(cooperativePayments.id, payment.id));
      }

      return res.json({
        status: data.status,
        message: "Payment verification failed or pending",
      });
    }
  } catch (error: any) {
    console.error("Payment verification error:", error.response?.data || error.message);
    return res.status(500).json({ error: "Failed to verify transaction status" });
  }
});

// ─────────────────────────────────────────────
// POST /cooperative/join
// Called automatically after EEWYLA application is submitted.
// Public — no auth required.
// Body: { applicationId }
// ─────────────────────────────────────────────
router.post("/join", async (req: Request, res: Response) => {
  const schema = z.object({
    applicationId: z.string().uuid().optional().nullable(),
    cooperativeId: z.string().uuid().optional().nullable(),
    firstName: z.string().optional().nullable(),
    lastName: z.string().optional().nullable(),
    email: z.string().email().optional().nullable().or(z.literal("")),
    phone: z.string().min(1, "Phone number is required"),
    address: z.string().optional().nullable(),
    
    // New spreadsheet fields
    memberId: z.string().optional().nullable(),
    fullName: z.string().min(1, "Full Legal Name is required"),
    gender: z.string().optional().nullable(),
    dateOfBirth: z.string().optional().nullable(),
    lga: z.string().optional().nullable(),
    zoneCluster: z.string().optional().nullable(),
    locationId: z.string().optional().nullable(),
    regionId: z.string().optional().nullable(),
    occupation: z.string().optional().nullable(),
    livestockType: z.string().optional().nullable(),
    yearsOfExperience: z.string().optional().nullable(),
    idType: z.string().optional().nullable(),
    idNumber: z.string().optional().nullable(),
    nextOfKinName: z.string().optional().nullable(),
    nextOfKinPhone: z.string().optional().nullable(),
    // registrationFeePaid is intentionally excluded — it must ONLY be set by the payment verification endpoint
    monthlyContributionAmount: z.string().optional().nullable(),
    attendanceCommitment: z.string().optional().nullable(),
    qualifiedForTraining: z.string().optional().nullable(),
    whatsappNumber: z.string().optional().nullable(),
    signature: z.string().optional().nullable(),
    remarks: z.string().optional().nullable(),
    
    agreesToConstitution: z.boolean().optional().default(false),
    willingToContribute: z.boolean().optional().default(false),
  });

  const parsed = schema.safeParse(req.body);
  if (!parsed.success) {
    return res.status(400).json({ error: parsed.error.flatten() });
  }
  // Email is optional on join; when given it must be able to receive mail.
  if (parsed.data.email && (await rejectBadEmail(res, parsed.data.email))) return;

  const {
    applicationId,
    cooperativeId,
    firstName,
    lastName,
    email,
    phone,
    address,
    memberId,
    fullName,
    gender,
    dateOfBirth,
    lga,
    zoneCluster,
    locationId,
    regionId,
    occupation,
    livestockType,
    yearsOfExperience,
    idType,
    idNumber,
    nextOfKinName,
    nextOfKinPhone,
    // registrationFeePaid intentionally not destructured — always forced to "NO" on insert
    monthlyContributionAmount,
    attendanceCommitment,
    qualifiedForTraining,
    whatsappNumber,
    signature,
    remarks,
    agreesToConstitution,
    willingToContribute,
  } = parsed.data;

  try {
    // Resolve cooperative ID, default to Ibadan North if none specified (safeguard)
    let finalCooperativeId = cooperativeId;
    if (!finalCooperativeId) {
      const [defaultCoop] = await db
        .select()
        .from(cooperatives)
        .where(eq(cooperatives.name, "Ibadan North"))
        .limit(1);
      if (defaultCoop) {
        finalCooperativeId = defaultCoop.id;
      }
    }

    let finalFirstName = firstName;
    let finalLastName = lastName;
    
    if (!finalFirstName && !finalLastName && fullName) {
      const parts = fullName.trim().split(/\s+/);
      finalFirstName = parts[0] || "";
      finalLastName = parts.slice(1).join(" ") || "";
    }

    let memberData: any = {
      cooperativeId: finalCooperativeId ?? undefined,
      agreesToConstitution: agreesToConstitution ?? false,
      willingToContribute: willingToContribute ?? false,
      status: "active",
      
      memberId: memberId ?? undefined,
      fullName: fullName ?? undefined,
      gender: gender ?? undefined,
      dateOfBirth: dateOfBirth ?? undefined,
      lga: lga ?? undefined,
      zoneCluster: zoneCluster ?? undefined,
      locationId: locationId ?? undefined,
      regionId: regionId ?? undefined,
      occupation: occupation ?? undefined,
      livestockType: livestockType ?? undefined,
      yearsOfExperience: yearsOfExperience ?? undefined,
      idType: idType ?? undefined,
      idNumber: idNumber ?? undefined,
      nextOfKinName: nextOfKinName ?? undefined,
      nextOfKinPhone: nextOfKinPhone ?? undefined,
      registrationFeePaid: "NO", // Always start as unpaid — only the /payment/verify endpoint may set this to "YES"
      monthlyContributionAmount: monthlyContributionAmount ?? undefined,
      attendanceCommitment: attendanceCommitment ?? undefined,
      qualifiedForTraining: qualifiedForTraining ?? undefined,
      whatsappNumber: whatsappNumber ?? undefined,
      signature: signature ?? undefined,
      remarks: remarks ?? undefined,
    };

    if (applicationId) {
      // Fetch the linked application
      const [application] = await db
        .select()
        .from(applications)
        .where(eq(applications.id, applicationId))
        .limit(1);

      if (!application) {
        return res.status(404).json({ error: "Application not found" });
      }

      memberData = {
        ...memberData,
        applicationId,
        firstName: application.firstName,
        lastName: application.lastName,
        email: application.email,
        phone: application.phone,
        address: application.address ?? undefined,
        fullName: memberData.fullName || `${application.firstName} ${application.lastName}`,
      };
    } else {
      if (!phone) {
        return res.status(400).json({ error: "Phone number is required for direct registration" });
      }
      memberData = {
        ...memberData,
        firstName: finalFirstName ?? undefined,
        lastName: finalLastName ?? undefined,
        email: email || undefined,
        phone,
        address: address ?? undefined,
      };
    }

    // Duplicate email check
    if (memberData.email) {
      const [dupEmail] = await db
        .select({ id: cooperativeMembers.id })
        .from(cooperativeMembers)
        .where(eq(sql`LOWER(${cooperativeMembers.email})`, memberData.email.toLowerCase()))
        .limit(1);
      if (dupEmail) {
        return res.status(409).json({ error: "A member with this email already exists." });
      }
    }

    // Duplicate phone check
    if (memberData.phone) {
      const [dupPhone] = await db
        .select({ id: cooperativeMembers.id })
        .from(cooperativeMembers)
        .where(eq(cooperativeMembers.phone, memberData.phone))
        .limit(1);
      if (dupPhone) {
        return res.status(409).json({ error: "A member with this phone number already exists." });
      }
    }

    // Duplicate name check (regular & inversed, case-insensitive)
    if (memberData.firstName && memberData.lastName) {
      const fNameLower = memberData.firstName.toLowerCase();
      const lNameLower = memberData.lastName.toLowerCase();
      const [dupName] = await db
        .select({ id: cooperativeMembers.id })
        .from(cooperativeMembers)
        .where(
          sql`(LOWER(${cooperativeMembers.firstName}) = ${fNameLower} AND LOWER(${cooperativeMembers.lastName}) = ${lNameLower}) OR 
              (LOWER(${cooperativeMembers.firstName}) = ${lNameLower} AND LOWER(${cooperativeMembers.lastName}) = ${fNameLower})`
        )
        .limit(1);
      if (dupName) {
        return res.status(409).json({ error: "A member with this name already exists." });
      }
    }

    // Check if already a member of this cooperative (idempotent)
    const [existing] = await db
      .select()
      .from(cooperativeMembers)
      .where(
        and(
          memberData.email
            ? eq(cooperativeMembers.email, memberData.email)
            : eq(cooperativeMembers.phone, memberData.phone),
          finalCooperativeId 
            ? eq(cooperativeMembers.cooperativeId, finalCooperativeId)
            : eq(cooperativeMembers.agreesToConstitution, true) // fallback
        )
      )
      .limit(1);

    if (existing) {
      return res.json({
        message: "Already a cooperative member",
        member: existing,
      });
    }

    // Auto-generate memberId if not provided
    if (!memberData.memberId) {
      let resolvedStateName = "Oyo State";
      if (finalCooperativeId) {
        const [coop] = await db
          .select({ state: cooperatives.state })
          .from(cooperatives)
          .where(eq(cooperatives.id, finalCooperativeId))
          .limit(1);
        if (coop) {
          resolvedStateName = coop.state;
        }
      } else {
        const [defaultCoop] = await db
          .select({ state: cooperatives.state })
          .from(cooperatives)
          .where(eq(cooperatives.name, "Ibadan North"))
          .limit(1);
        if (defaultCoop) {
          resolvedStateName = defaultCoop.state;
        }
      }

      const stateCode = (resolvedStateName || "OYO")
        .replace(/State/i, "")
        .trim()
        .toUpperCase();
      
      const statePrefix = stateCode.split(/\s+/).length > 1
        ? stateCode.split(/\s+/).map((w: string) => w[0]).join("").substring(0, 3)
        : stateCode.substring(0, 3);

      const countResult = await db
        .select({ count: count() })
        .from(cooperativeMembers);
      
      const nextCount = Number(countResult[0]?.count || 0) + 1;
      const paddedCount = String(nextCount).padStart(4, "0");
      memberData.memberId = `${statePrefix}-COOP-${paddedCount}`;
    }

    // Create the cooperative member record
    const [member] = await db
      .insert(cooperativeMembers)
      .values(memberData)
      .returning();

    // Fetch cooperative name for notification
    let cooperativeName = "EEWYLA Cooperative";
    if (member.cooperativeId) {
      const [coop] = await db
        .select()
        .from(cooperatives)
        .where(eq(cooperatives.id, member.cooperativeId))
        .limit(1);
      if (coop) {
        cooperativeName = coop.name;
      }
    }

    // Publish event so notifications-service sends the welcome email
    await publishEvent("cooperative.member_joined", {
      memberId: member.id,
      applicationId,
      email: member.email,
      firstName: member.firstName,
      lastName: member.lastName,
      cooperativeName,
      joinedAt: member.joinedAt.toISOString(),
    });

    return res.status(201).json({
      message: `Successfully joined ${cooperativeName}`,
      member,
    });
  } catch (err) {
    console.error("[cooperative] join error:", err);
    return res.status(500).json({ error: "Failed to join cooperative" });
  }
});

// ─────────────────────────────────────────────
// GET /cooperative/members
// Admin only — list all cooperative members
// ─────────────────────────────────────────────
router.get("/members", async (req: Request, res: Response) => {
  const scope = resolveScope(req);
  if (!scope) return res.status(403).json({ error: NO_SCOPE_ERROR });

  const page = req.query.page ? parseInt(req.query.page as string, 10) : undefined;
  const limit = req.query.limit ? parseInt(req.query.limit as string, 10) : undefined;
  const search = req.query.search ? (req.query.search as string).trim() : undefined;

  try {
    const query = db
      .select({
        id: cooperativeMembers.id,
        applicationId: cooperativeMembers.applicationId,
        cooperativeId: cooperativeMembers.cooperativeId,
        cooperativeName: cooperatives.name,
        firstName: cooperativeMembers.firstName,
        lastName: cooperativeMembers.lastName,
        email: cooperativeMembers.email,
        phone: cooperativeMembers.phone,
        address: cooperativeMembers.address,
        
        memberId: cooperativeMembers.memberId,
        fullName: cooperativeMembers.fullName,
        gender: cooperativeMembers.gender,
        dateOfBirth: cooperativeMembers.dateOfBirth,
        lga: cooperativeMembers.lga,
        zoneCluster: cooperativeMembers.zoneCluster,
        locationId: cooperativeMembers.locationId,
        regionId: cooperativeMembers.regionId,
        occupation: cooperativeMembers.occupation,
        livestockType: cooperativeMembers.livestockType,
        yearsOfExperience: cooperativeMembers.yearsOfExperience,
        idType: cooperativeMembers.idType,
        idNumber: cooperativeMembers.idNumber,
        nextOfKinName: cooperativeMembers.nextOfKinName,
        nextOfKinPhone: cooperativeMembers.nextOfKinPhone,
        registrationFeePaid: cooperativeMembers.registrationFeePaid,
        monthlyContributionAmount: cooperativeMembers.monthlyContributionAmount,
        attendanceCommitment: cooperativeMembers.attendanceCommitment,
        qualifiedForTraining: cooperativeMembers.qualifiedForTraining,
        whatsappNumber: cooperativeMembers.whatsappNumber,
        signature: cooperativeMembers.signature,
        remarks: cooperativeMembers.remarks,
        
        agreesToConstitution: cooperativeMembers.agreesToConstitution,
        willingToContribute: cooperativeMembers.willingToContribute,
        status: cooperativeMembers.status,
        joinedAt: cooperativeMembers.joinedAt,
        updatedAt: cooperativeMembers.updatedAt,
      })
      .from(cooperativeMembers)
      .leftJoin(cooperatives, eq(cooperativeMembers.cooperativeId, cooperatives.id));

    let finalQuery = query as any;
    const conditions: any[] = [];

    const scopeCond = scopeCondition(scope);
    if (scopeCond) conditions.push(scopeCond);

    if (search) {
      conditions.push(
        or(
          ilike(cooperativeMembers.firstName, `%${search}%`),
          ilike(cooperativeMembers.lastName, `%${search}%`),
          ilike(cooperativeMembers.email, `%${search}%`),
          ilike(cooperativeMembers.phone, `%${search}%`),
          ilike(cooperativeMembers.memberId, `%${search}%`)
        )
      );
    }

    if (conditions.length > 0) {
      finalQuery = finalQuery.where(and(...conditions));
    }

    const orderedQuery = finalQuery.orderBy(cooperativeMembers.joinedAt);

    if (page || limit) {
      const pageNum = page && page > 0 ? page : 1;
      const limitNum = limit && limit > 0 ? limit : 25;
      const offsetNum = (pageNum - 1) * limitNum;

      const [allMatched, paginatedMembers] = await Promise.all([
        finalQuery,
        orderedQuery.limit(limitNum).offset(offsetNum),
      ]);

      const total = allMatched.length;
      const totalPages = Math.ceil(total / limitNum);

      return res.json({
        data: paginatedMembers,
        members: paginatedMembers,
        total,
        page: pageNum,
        limit: limitNum,
        totalPages,
      });
    }

    const members = await orderedQuery;
    return res.json(members);
  } catch (err) {
    console.error("[cooperative] fetch members error:", err);
    return res.status(500).json({ error: "Failed to fetch cooperative members" });
  }
});

// ─────────────────────────────────────────────
// GET /cooperative/members/status/:status
// Admin/Coordinator — list cooperative members by status
// ─────────────────────────────────────────────
router.get("/members/status/:status", async (req: Request, res: Response) => {
  const { status } = req.params;
  const scope = resolveScope(req);
  if (!scope) return res.status(403).json({ error: NO_SCOPE_ERROR });

  if (status !== "active" && status !== "inactive") {
    return res.status(400).json({ error: "Invalid status value" });
  }

  try {
    const conditions = [eq(cooperativeMembers.status, status)];
    const scopeCond = scopeCondition(scope);
    if (scopeCond) conditions.push(scopeCond);

    const members = await db
      .select({
        id: cooperativeMembers.id,
        applicationId: cooperativeMembers.applicationId,
        cooperativeId: cooperativeMembers.cooperativeId,
        cooperativeName: cooperatives.name,
        firstName: cooperativeMembers.firstName,
        lastName: cooperativeMembers.lastName,
        email: cooperativeMembers.email,
        phone: cooperativeMembers.phone,
        address: cooperativeMembers.address,
        
        memberId: cooperativeMembers.memberId,
        fullName: cooperativeMembers.fullName,
        gender: cooperativeMembers.gender,
        dateOfBirth: cooperativeMembers.dateOfBirth,
        lga: cooperativeMembers.lga,
        zoneCluster: cooperativeMembers.zoneCluster,
        locationId: cooperativeMembers.locationId,
        regionId: cooperativeMembers.regionId,
        occupation: cooperativeMembers.occupation,
        livestockType: cooperativeMembers.livestockType,
        yearsOfExperience: cooperativeMembers.yearsOfExperience,
        idType: cooperativeMembers.idType,
        idNumber: cooperativeMembers.idNumber,
        nextOfKinName: cooperativeMembers.nextOfKinName,
        nextOfKinPhone: cooperativeMembers.nextOfKinPhone,
        registrationFeePaid: cooperativeMembers.registrationFeePaid,
        monthlyContributionAmount: cooperativeMembers.monthlyContributionAmount,
        attendanceCommitment: cooperativeMembers.attendanceCommitment,
        qualifiedForTraining: cooperativeMembers.qualifiedForTraining,
        whatsappNumber: cooperativeMembers.whatsappNumber,
        signature: cooperativeMembers.signature,
        remarks: cooperativeMembers.remarks,
        
        agreesToConstitution: cooperativeMembers.agreesToConstitution,
        willingToContribute: cooperativeMembers.willingToContribute,
        status: cooperativeMembers.status,
        joinedAt: cooperativeMembers.joinedAt,
        updatedAt: cooperativeMembers.updatedAt,
      })
      .from(cooperativeMembers)
      .leftJoin(cooperatives, eq(cooperativeMembers.cooperativeId, cooperatives.id))
      .where(and(...conditions))
      .orderBy(cooperativeMembers.joinedAt);

    return res.json(members);
  } catch (err) {
    console.error("[cooperative] fetch members by status error:", err);
    return res.status(500).json({ error: "Failed to fetch cooperative members by status" });
  }
});

// ─────────────────────────────────────────────
// GET /cooperative/members/me
// Get the logged-in member's cooperative details
// ─────────────────────────────────────────────
router.get("/members/me", async (req: Request, res: Response) => {
  const email = req.headers["x-user-email"] as string;
  if (!email) {
    return res.status(400).json({ error: "Missing user email header" });
  }

  try {
    let [member] = await db
      .select({
        id: cooperativeMembers.id,
        cooperativeId: cooperativeMembers.cooperativeId,
        cooperativeName: cooperatives.name,
        whatsappLink: cooperatives.whatsappLink,
        registrationFee: cooperatives.registrationFee,
        monthlyContribution: cooperatives.monthlyContribution,
        firstName: cooperativeMembers.firstName,
        lastName: cooperativeMembers.lastName,
        email: cooperativeMembers.email,
        phone: cooperativeMembers.phone,
        lga: cooperativeMembers.lga,
        memberId: cooperativeMembers.memberId,
        registrationFeePaid: cooperativeMembers.registrationFeePaid,
        monthlyContributionAmount: cooperativeMembers.monthlyContributionAmount,
        status: cooperativeMembers.status,
        joinedAt: cooperativeMembers.joinedAt,
      })
      .from(cooperativeMembers)
      .leftJoin(cooperatives, eq(cooperativeMembers.cooperativeId, cooperatives.id))
      .where(eq(cooperativeMembers.email, email))
      .limit(1);

    if (!member) {
      return res.status(404).json({ error: "Cooperative member record not found" });
    }

    // Runtime auto-generation fallback for existing members without memberId
    if (!member.memberId) {
      let resolvedStateName = "Oyo State";
      if (member.cooperativeId) {
        const [coop] = await db
          .select({ state: cooperatives.state })
          .from(cooperatives)
          .where(eq(cooperatives.id, member.cooperativeId))
          .limit(1);
        if (coop) {
          resolvedStateName = coop.state;
        }
      }

      const stateCode = (resolvedStateName || "OYO")
        .replace(/State/i, "")
        .trim()
        .toUpperCase();
      
      const statePrefix = stateCode.split(/\s+/).length > 1
        ? stateCode.split(/\s+/).map((w: string) => w[0]).join("").substring(0, 3)
        : stateCode.substring(0, 3);

      const countResult = await db
        .select({ count: count() })
        .from(cooperativeMembers);
      
      const nextCount = Number(countResult[0]?.count || 0) + 1;
      const paddedCount = String(nextCount).padStart(4, "0");
      const generatedId = `${statePrefix}-COOP-${paddedCount}`;

      await db
        .update(cooperativeMembers)
        .set({ memberId: generatedId })
        .where(eq(cooperativeMembers.id, member.id));

      member.memberId = generatedId;
    }

    return res.json({
      ...member,
      monthlyContributionAmount: member.monthlyContributionAmount || String(member.monthlyContribution ?? 2000),
    });
  } catch (err) {
    console.error("[cooperative] fetch self member record error:", err);
    return res.status(500).json({ error: "Failed to fetch self member record" });
  }
});

// ─────────────────────────────────────────────
// GET /cooperative/members/me/payments
// Get the logged-in member's payment history
// ─────────────────────────────────────────────
router.get("/members/me/payments", async (req: Request, res: Response) => {
  const email = req.headers["x-user-email"] as string;
  if (!email) {
    return res.status(400).json({ error: "Missing user email header" });
  }

  try {
    const [member] = await db
      .select()
      .from(cooperativeMembers)
      .where(eq(cooperativeMembers.email, email))
      .limit(1);

    if (!member) {
      return res.status(404).json({ error: "Member not found" });
    }

    const payments = await db
      .select({
        id: cooperativePayments.id,
        amount: cooperativePayments.amount,
        currency: cooperativePayments.currency,
        reference: cooperativePayments.reference,
        status: cooperativePayments.status,
        createdAt: cooperativePayments.createdAt,
        updatedAt: cooperativePayments.updatedAt,
      })
      .from(cooperativePayments)
      .where(eq(cooperativePayments.memberId, member.id))
      .orderBy(cooperativePayments.createdAt);

    return res.json(payments);
  } catch (err) {
    console.error("[cooperative] fetch member payments error:", err);
    return res.status(500).json({ error: "Failed to fetch payments" });
  }
});

// ─────────────────────────────────────────────
// GET /cooperative/members/:id
// Admin/Coordinator — get a single cooperative member
// ─────────────────────────────────────────────
router.get("/members/:id", async (req: Request, res: Response) => {
  const scope = resolveScope(req);
  if (!scope) return res.status(403).json({ error: NO_SCOPE_ERROR });

  try {
    const [member] = await db
      .select()
      .from(cooperativeMembers)
      .where(eq(cooperativeMembers.id, req.params.id))
      .limit(1);

    if (!member) {
      return res.status(404).json({ error: "Member not found" });
    }

    if (!(await memberInScope(scope, member))) {
      return res.status(403).json({ error: OUT_OF_SCOPE_ERROR });
    }

    return res.json(member);
  } catch {
    return res.status(500).json({ error: "Failed to fetch member" });
  }
});

// ─────────────────────────────────────────────
// GET /cooperative/members/by-application/:applicationId
// Get cooperative member record by application ID
// NOTE: must be defined before /members/:id so Express
// doesn't match "by-application" as an :id param
// ─────────────────────────────────────────────
router.get(
  "/members/by-application/:applicationId",
  async (req: Request, res: Response) => {
    const scope = resolveScope(req);
    if (!scope) return res.status(403).json({ error: NO_SCOPE_ERROR });

    try {
      const [member] = await db
        .select()
        .from(cooperativeMembers)
        .where(eq(cooperativeMembers.applicationId, req.params.applicationId))
        .limit(1);

      if (!member) {
        return res
          .status(404)
          .json({ error: "No cooperative record found for this application" });
      }

      if (!(await memberInScope(scope, member))) {
        return res.status(403).json({ error: OUT_OF_SCOPE_ERROR });
      }

      return res.json(member);
    } catch {
      return res.status(500).json({ error: "Failed to fetch member" });
    }
  }
);

// ─────────────────────────────────────────────
// PATCH /cooperative/members/:id
// Admin/Coordinator — update a member
// ─────────────────────────────────────────────
router.patch("/members/:id", async (req: Request, res: Response) => {
  const scope = resolveScope(req);
  if (!scope) return res.status(403).json({ error: NO_SCOPE_ERROR });

  const schema = z.object({
    status: z.enum(["active", "inactive"]).optional(),
    livestockType: z.string().optional(),
    willingToContribute: z.boolean().optional(),
    agreesToConstitution: z.boolean().optional(),
    remarks: z.string().optional().nullable(),
    registrationFeePaid: z.enum(["YES", "NO"]).optional(),
  });

  const parsed = schema.safeParse(req.body);
  if (!parsed.success) {
    return res.status(400).json({ error: parsed.error.flatten() });
  }

  try {
    const [existing] = await db
      .select()
      .from(cooperativeMembers)
      .where(eq(cooperativeMembers.id, req.params.id))
      .limit(1);

    if (!existing) {
      return res.status(404).json({ error: "Member not found" });
    }

    if (!(await memberInScope(scope, existing))) {
      return res.status(403).json({ error: OUT_OF_SCOPE_ERROR });
    }

    const [updated] = await db
      .update(cooperativeMembers)
      .set({
        ...parsed.data,
        updatedAt: new Date(),
      })
      .where(eq(cooperativeMembers.id, req.params.id))
      .returning();

    return res.json(updated);
  } catch (err) {
    console.error("[cooperative] patch error:", err);
    return res.status(500).json({ error: "Failed to update member" });
  }
});

// ─────────────────────────────────────────────
// DELETE /cooperative/members/:id
// Admin/Coordinator — delete a member (decline manual registry)
// ─────────────────────────────────────────────
router.delete("/members/:id", async (req: Request, res: Response) => {
  const scope = resolveScope(req);
  if (!scope) return res.status(403).json({ error: NO_SCOPE_ERROR });

  try {
    const [existing] = await db
      .select()
      .from(cooperativeMembers)
      .where(eq(cooperativeMembers.id, req.params.id))
      .limit(1);

    if (!existing) {
      return res.status(404).json({ error: "Member not found" });
    }

    if (!(await memberInScope(scope, existing))) {
      return res.status(403).json({ error: OUT_OF_SCOPE_ERROR });
    }

    await db.delete(cooperativeMembers).where(eq(cooperativeMembers.id, req.params.id));
    return res.json({ message: "Member declined and removed successfully" });
  } catch (err) {
    console.error("[cooperative] delete member error:", err);
    return res.status(500).json({ error: "Failed to delete member" });
  }
});


// ─────────────────────────────────────────────
// GET /cooperative/stats
// Admin/Coordinator — quick stats for the dashboard
// ─────────────────────────────────────────────
router.get("/stats", async (req: Request, res: Response) => {
  const scope = resolveScope(req);
  if (!scope) return res.status(403).json({ error: NO_SCOPE_ERROR });

  try {
    const getStatsQuery = (status?: "active" | "inactive") => {
      const conds = [];
      if (status) conds.push(eq(cooperativeMembers.status, status));
      const scopeCond = scopeCondition(scope);
      if (scopeCond) conds.push(scopeCond);

      // Joined so state and zone scopes can filter on the cooperative.
      return db
        .select({ count: count() })
        .from(cooperativeMembers)
        .leftJoin(cooperatives, eq(cooperativeMembers.cooperativeId, cooperatives.id))
        .where(conds.length > 0 ? and(...conds) : undefined);
    };

    const totalQuery = getStatsQuery();
    const activeQuery = getStatsQuery("active");
    const inactiveQuery = getStatsQuery("inactive");

    const [total] = await totalQuery;
    const [active] = await activeQuery;
    const [inactive] = await inactiveQuery;

    return res.json({
      total: Number(total.count),
      active: Number(active.count),
      inactive: Number(inactive.count),
    });
  } catch (err) {
    console.error("[cooperative] fetch stats error:", err);
    return res.status(500).json({ error: "Failed to fetch cooperative stats" });
  }
});

// ─────────────────────────────────────────────────────────────
// GET /cooperative/:id
// Public/Admin — get single cooperative detail with its members
// ─────────────────────────────────────────────────────────────
router.get("/:id", async (req: Request, res: Response) => {
  try {
    const [coop] = await db
      .select()
      .from(cooperatives)
      .where(eq(cooperatives.id, req.params.id))
      .limit(1);

    if (!coop) {
      return res.status(404).json({ error: "Cooperative not found" });
    }

    const members = await db
      .select()
      .from(cooperativeMembers)
      .where(eq(cooperativeMembers.cooperativeId, req.params.id))
      .orderBy(cooperativeMembers.joinedAt);

    return res.json({ cooperative: coop, members });
  } catch (err) {
    console.error("[cooperative] fetch cooperative by id error:", err);
    return res.status(500).json({ error: "Failed to fetch cooperative details" });
  }
});

// ─────────────────────────────────────────────────────────────
// PATCH /cooperative/:id
// Admin only — update cooperative details
// ─────────────────────────────────────────────────────────────
router.patch("/:id", async (req: Request, res: Response) => {
  const schema = z.object({
    name: z.string().min(1, "Name is required").optional(),
    state: z.string().min(1, "State is required").optional(),
    description: z.string().optional().nullable(),
    locationId: z.string().optional().nullable(),
    regionId: z.string().optional().nullable(),
    zone: z.string().optional().nullable(),
    lga: z.string().optional().nullable(),
    isActive: z.boolean().optional(),
    whatsappLink: z.string().optional().nullable(),
    registrationFee: z.number().optional().nullable(),
    monthlyContribution: z.number().optional().nullable(),
    registrationStatus: z.enum(["formal", "pending"]).optional(),
  });

  const parsed = schema.safeParse(req.body);
  if (!parsed.success) {
    return res.status(400).json({ error: parsed.error.flatten() });
  }

  try {
    const [existing] = await db
      .select()
      .from(cooperatives)
      .where(eq(cooperatives.id, req.params.id))
      .limit(1);

    if (!existing) {
      return res.status(404).json({ error: "Cooperative not found" });
    }

    const [updated] = await db
      .update(cooperatives)
      .set({
        ...parsed.data,
        updatedAt: new Date(),
      })
      .where(eq(cooperatives.id, req.params.id))
      .returning();

    return res.json(updated);
  } catch (err: any) {
    console.error("[cooperative] update error:", err);
    if (err.code === "23505") { // unique violation code in PG
      return res.status(409).json({ error: "A cooperative with this name already exists" });
    }
    return res.status(500).json({ error: "Failed to update cooperative" });
  }
});

// ─────────────────────────────────────────────
// ANNOUNCEMENTS
// ─────────────────────────────────────────────
// ANNOUNCEMENTS & BROADCAST ROUTES (Static routes must be above dynamic :id routes)
// ─────────────────────────────────────────────

async function ensureAnnouncementsColumnsExist() {
  try {
    await db.execute(sql`ALTER TABLE announcements ADD COLUMN IF NOT EXISTS target_audience varchar(50) DEFAULT 'all'`);
    await db.execute(sql`ALTER TABLE announcements ADD COLUMN IF NOT EXISTS image_url text`);
    await db.execute(sql`ALTER TABLE announcements ADD COLUMN IF NOT EXISTS is_pinned boolean DEFAULT false`);
  } catch (err) {
    console.warn("[cooperative] Auto-migration column check warning:", err);
  }
}

// GET /cooperative/announcements/broadcast (Fetch all broadcast announcements)
router.get("/announcements/broadcast", async (req: Request, res: Response) => {
  await ensureAnnouncementsColumnsExist();

  try {
    const list = await db
      .select({
        id: announcements.id,
        cooperativeId: announcements.cooperativeId,
        title: announcements.title,
        content: announcements.content,
        level: announcements.level,
        targetAudience: announcements.targetAudience,
        imageUrl: announcements.imageUrl,
        isPinned: announcements.isPinned,
        postedBy: announcements.postedBy,
        createdAt: announcements.createdAt,
      })
      .from(announcements)
      .orderBy(desc(announcements.createdAt))
      .limit(500);

    const seen = new Set();
    const unique = list.filter((a) => {
      const titleStr = (a.title || "").trim().toLowerCase();
      const contentStr = (a.content || "").trim().toLowerCase();
      const key = a.id ? a.id : `${titleStr}_${contentStr}`;
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    });

    return res.status(200).json(unique);
  } catch (err: any) {
    console.warn("[cooperative] Primary fetch broadcast failed, attempting raw core column query:", err?.message);
    try {
      const rawRes = await db.execute(sql`
        SELECT 
          id, 
          cooperative_id as "cooperativeId", 
          title, 
          content, 
          level, 
          posted_by as "postedBy", 
          created_at as "createdAt"
        FROM announcements 
        ORDER BY created_at DESC 
        LIMIT 500
      `);

      const rawData: any = rawRes;
      const rows = (rawData?.rows || rawData || []) as any[];
      const mapped = rows.map((a: any) => ({
        id: a.id,
        cooperativeId: a.cooperativeId,
        title: a.title,
        content: a.content,
        level: a.level || "global",
        targetAudience: a.targetAudience || "all",
        imageUrl: a.imageUrl || a.image_url || null,
        isPinned: Boolean(a.isPinned || a.is_pinned || false),
        postedBy: a.postedBy || a.posted_by || "Admin",
        createdAt: a.createdAt || a.created_at,
      }));

      const seen = new Set();
      const unique = mapped.filter((a) => {
        const titleStr = (a.title || "").trim().toLowerCase();
        const contentStr = (a.content || "").trim().toLowerCase();
        const key = a.id ? a.id : `${titleStr}_${contentStr}`;
        if (seen.has(key)) return false;
        seen.add(key);
        return true;
      });

      return res.status(200).json(unique);
    } catch (fallbackErr: any) {
      console.error("[cooperative] fetch broadcasts raw fallback error:", fallbackErr);
      return res.status(500).json({ error: fallbackErr?.message || "Failed to fetch broadcast announcements" });
    }
  }
});

// POST /cooperative/announcements/broadcast
router.post("/announcements/broadcast", async (req: Request, res: Response) => {
  await ensureAnnouncementsColumnsExist();

  const role = req.headers["x-user-role"] as string;
  const assignedLga = req.headers["x-user-assigned-lga"] as string;
  const assignedState = req.headers["x-user-assigned-state"] as string;
  const assignedZone = req.headers["x-user-assigned-zone"] as string;

  const schema = z.object({
    title: z.string().trim().min(1, "Title is required"),
    content: z.string().trim().min(1, "Content is required"),
    level: z.string().default("global"),
    targetAudience: z.string().optional().default("all"),
    imageUrl: z.string().optional().nullable(),
    isPinned: z.boolean().optional().default(false),
    postedBy: z.string().trim().min(1, "postedBy is required"),
    targetCooperativeId: z.string().uuid().optional().nullable(),
  });

  const parsed = schema.safeParse(req.body);
  if (!parsed.success) {
    return res.status(400).json({ error: parsed.error.flatten() });
  }

  const { title, content, level, targetAudience, imageUrl, isPinned, postedBy, targetCooperativeId } = parsed.data;

  try {
    const allCoops = await db
      .select({
        id: cooperatives.id,
        name: cooperatives.name,
        state: cooperatives.state,
        zone: cooperatives.zone,
        lga: cooperatives.lga,
        isActive: cooperatives.isActive,
      })
      .from(cooperatives)
      .where(eq(cooperatives.isActive, true));

    let targetCoops: any[] = [];

    const normalize = (str: string | null | undefined) => {
      if (!str) return "";
      return str.toLowerCase().replace(/\s+/g, "").replace(/state/g, "").trim();
    };

    if (role === "admin" || role === "sub_admin" || role === "corper") {
      if (targetCooperativeId) {
        targetCoops = allCoops.filter(c => c.id === targetCooperativeId);
      } else {
        targetCoops = allCoops;
      }
    } else if (role === "coordinator") {
      if (level === "state") {
        if (!assignedState) {
          return res.status(403).json({ error: "State scope unauthorized (no assigned state)" });
        }
        const normState = normalize(assignedState);
        targetCoops = allCoops.filter(c => normalize(c.state).includes(normState) || normState.includes(normalize(c.state)));
      } else if (level === "zone") {
        if (!assignedZone) {
          return res.status(403).json({ error: "Zone scope unauthorized (no assigned zone)" });
        }
        const normZone = normalize(assignedZone);
        targetCoops = allCoops.filter(c => normalize(c.zone).includes(normZone) || normZone.includes(normalize(c.zone)));
      } else if (level === "lga" || level === "cooperative") {
        if (!assignedLga) {
          return res.status(403).json({ error: "LGA scope unauthorized (no assigned LGA)" });
        }
        const normLga = normalize(assignedLga);
        targetCoops = allCoops.filter(c => normalize(c.lga).includes(normLga) || normLga.includes(normalize(c.lga)) || normalize(c.name).includes(normLga));
      }
    } else {
      return res.status(403).json({ error: "Only admins, corpers, and coordinators can broadcast announcements" });
    }

    // Determine primary cooperative ID reference to satisfy foreign key requirement
    let primaryCoopId: string | null = targetCooperativeId || targetCoops[0]?.id || allCoops[0]?.id || null;
    if (!primaryCoopId) {
      const [anyCoop] = await db.select({ id: cooperatives.id }).from(cooperatives).limit(1);
      if (anyCoop) primaryCoopId = anyCoop.id;
    }

    if (!primaryCoopId) {
      return res.status(400).json({ error: "No active cooperative available to attach announcement to" });
    }

    try {
      const [ann] = await db
        .insert(announcements)
        .values({
          cooperativeId: primaryCoopId,
          title,
          content,
          level,
          targetAudience: targetAudience || "all",
          imageUrl: imageUrl || null,
          isPinned: isPinned || false,
          postedBy,
        })
        .returning();

      return res.status(201).json({
        message: "Announcement successfully published",
        count: 1,
        announcements: [ann],
      });
    } catch (insertErr) {
      console.warn("[cooperative] Primary insert failed, falling back to core column raw SQL insert:", insertErr);
      const rawRes = await db.execute(sql`
        INSERT INTO announcements (cooperative_id, title, content, level, posted_by)
        VALUES (${primaryCoopId}, ${title}, ${content}, ${level}, ${postedBy})
        RETURNING id, cooperative_id as "cooperativeId", title, content, level, posted_by as "postedBy", created_at as "createdAt"
      `);

      const rawData: any = rawRes;
      const [ann] = (rawData?.rows || rawData || []) as any[];
      return res.status(201).json({
        message: "Announcement successfully published",
        count: 1,
        announcements: [{
          ...ann,
          targetAudience: targetAudience || "all",
          imageUrl: imageUrl || null,
          isPinned: isPinned || false,
        }],
      });
    }
  } catch (err) {
    console.error("[cooperative] broadcast error:", err);
    return res.status(500).json({ error: "Failed to broadcast announcement" });
  }
});

// GET /cooperative/:id/announcements
router.get("/:id/announcements", async (req: Request, res: Response) => {
  const { id } = req.params;
  if (id === "announcements") return res.status(400).json({ error: "Invalid cooperative ID" });
  try {
    const list = await db
      .select()
      .from(announcements)
      .where(eq(announcements.cooperativeId, id))
      .orderBy(desc(announcements.createdAt));
    return res.json(list);
  } catch (err: any) {
    console.error("[cooperative] fetch announcements error:", err);
    return res.status(500).json({ error: "Failed to fetch announcements" });
  }
});

// POST /cooperative/:id/announcements
router.post("/:id/announcements", async (req: Request, res: Response) => {
  const { id } = req.params;
  if (id === "announcements") return res.status(400).json({ error: "Invalid cooperative ID" });
  const schema = z.object({
    title: z.string().trim().min(1, "Title is required"),
    content: z.string().trim().min(1, "Content is required"),
    level: z.enum(["state", "zone", "lga", "cooperative"]).default("cooperative"),
    postedBy: z.string().trim().min(1, "postedBy is required"),
  });

  const parsed = schema.safeParse(req.body);
  if (!parsed.success) {
    return res.status(400).json({ error: parsed.error.flatten() });
  }

  try {
    const [coop] = await db
      .select({ id: cooperatives.id })
      .from(cooperatives)
      .where(eq(cooperatives.id, id))
      .limit(1);

    if (!coop) {
      return res.status(404).json({ error: "Cooperative not found" });
    }

    const [newAnnouncement] = await db
      .insert(announcements)
      .values({
        cooperativeId: id,
        ...parsed.data,
      })
      .returning();

    return res.status(201).json(newAnnouncement);
  } catch (err) {
    console.error("[cooperative] create announcement error:", err);
    return res.status(500).json({ error: "Failed to create announcement" });
  }
});

// PATCH /cooperative/announcements/:announcementId (Update announcement)
router.patch("/announcements/:announcementId", async (req: Request, res: Response) => {
  const { announcementId } = req.params;
  const schema = z.object({
    title: z.string().trim().optional(),
    content: z.string().trim().optional(),
    level: z.enum(["global", "state", "zone", "lga", "cooperative"]).optional(),
    postedBy: z.string().trim().optional(),
  });

  const parsed = schema.safeParse(req.body);
  if (!parsed.success) {
    return res.status(400).json({ error: parsed.error.flatten() });
  }

  try {
    const [existing] = await db
      .select()
      .from(announcements)
      .where(eq(announcements.id, announcementId));

    if (!existing) {
      return res.status(404).json({ error: "Announcement not found" });
    }

    const [updated] = await db
      .update(announcements)
      .set({
        ...parsed.data,
        updatedAt: new Date(),
      })
      .where(
        or(
          eq(announcements.id, announcementId),
          and(
            eq(announcements.title, existing.title),
            eq(announcements.content, existing.content)
          )
        )
      )
      .returning();

    return res.json({ message: "Announcement updated successfully", announcement: updated || existing });
  } catch (err) {
    console.error("[cooperative] update announcement error:", err);
    return res.status(500).json({ error: "Failed to update announcement" });
  }
});

// DELETE /cooperative/announcements/:announcementId (Delete broadcast announcement)
router.delete("/announcements/:announcementId", async (req: Request, res: Response) => {
  const { announcementId } = req.params;
  try {
    const [target] = await db
      .select()
      .from(announcements)
      .where(eq(announcements.id, announcementId));

    if (target) {
      await db
        .delete(announcements)
        .where(
          or(
            eq(announcements.id, announcementId),
            and(
              eq(announcements.title, target.title),
              eq(announcements.content, target.content)
            )
          )
        );
    } else {
      await db
        .delete(announcements)
        .where(eq(announcements.id, announcementId));
    }

    return res.json({ message: "Announcement deleted successfully" });
  } catch (err) {
    console.error("[cooperative] delete broadcast announcement error:", err);
    return res.status(500).json({ error: "Failed to delete announcement" });
  }
});

// DELETE /cooperative/:id/announcements/:announcementId
router.delete("/:id/announcements/:announcementId", async (req: Request, res: Response) => {
  const { announcementId } = req.params;
  try {
    const [deleted] = await db
      .delete(announcements)
      .where(eq(announcements.id, announcementId))
      .returning();

    if (!deleted) {
      return res.status(404).json({ error: "Announcement not found" });
    }

    return res.json({ message: "Announcement deleted successfully" });
  } catch (err) {
    console.error("[cooperative] delete announcement error:", err);
    return res.status(500).json({ error: "Failed to delete announcement" });
  }
});

// Startup backfill script for existing members missing memberId
export async function runCooperativeMemberIdBackfill() {
  try {
    const missing = await db
      .select({
        id: cooperativeMembers.id,
        cooperativeId: cooperativeMembers.cooperativeId,
      })
      .from(cooperativeMembers)
      .where(
        or(
          isNull(cooperativeMembers.memberId),
          eq(cooperativeMembers.memberId, "")
        )
      );

    if (missing.length === 0) {
      return;
    }

    console.log(`[Cooperative Backfill] Found ${missing.length} members missing memberId. Starting backfill...`);

    const coops = await db.select({ id: cooperatives.id, state: cooperatives.state }).from(cooperatives);
    const coopMap = new Map(coops.map(c => [c.id, c.state]));

    const [{ count: initialCount }] = await db
      .select({ count: count() })
      .from(cooperativeMembers);
    
    let currentTotalCount = Number(initialCount);

    for (const member of missing) {
      const stateName = (member.cooperativeId ? coopMap.get(member.cooperativeId) : null) || "Oyo State";
      
      const stateCode = stateName
        .replace(/State/i, "")
        .trim()
        .toUpperCase();
      
      const statePrefix = stateCode.split(/\s+/).length > 1
        ? stateCode.split(/\s+/).map((w: string) => w[0]).join("").substring(0, 3)
        : stateCode.substring(0, 3);

      currentTotalCount += 1;
      const paddedCount = String(currentTotalCount).padStart(4, "0");
      const generatedId = `${statePrefix}-COOP-${paddedCount}`;

      await db
        .update(cooperativeMembers)
        .set({ memberId: generatedId })
        .where(eq(cooperativeMembers.id, member.id));
    }

    console.log(`[Cooperative Backfill] Backfilled ${missing.length} member IDs successfully.`);
  } catch (err) {
    console.error("[Cooperative Backfill Error]:", err);
  }
}

export default router;