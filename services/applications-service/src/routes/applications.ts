import { Router, Request, Response } from "express";
import { eq, and, sql, count, inArray, isNull, asc, desc } from "drizzle-orm";
import { z } from "zod";
import { v4 as uuidv4 } from "uuid";
import postgres from "postgres";
import { db } from "../index";
import { applications } from "../db/schema";
import { publishEvent, publishEventConfirmed } from "../rabbitmq";
import { refereeVerificationService } from "../services/refereeVerificationService";
import { getMessagingProvider } from "../messaging";
import { checkCohortEligibility } from "../utils/cohortEligibility";
import { findAttachableIdDocument, claimIdDocument, releaseIdDocument } from "../services/idDocuments";
import { idDocumentExt } from "../utils/idDocumentValidator";
import { checkEmailAddress } from "../utils/emailCheck";
import {
  isApplicationEmailVerificationRequired,
  isValidApplicationEmailToken,
  issueApplicationEmailCode,
  verifyApplicationEmailCode,
} from "../services/applicationEmailVerification";
import { normalizeState, cleanLga } from "../utils/state";
import { normalizeReferralCode } from "../utils/referral";
import { referralStats, publicCommission } from "../utils/referralStats";
import { evaluateShortlist, parseJsonArray } from "../utils/shortlistRules";
import { buildApplicationFilters, withStatus, ogbomosoSql } from "../utils/applicationFilters";
import { actorFrom, logStatusChanges, logStatusChangesSafely } from "../utils/statusLog";
import { applicationSiteChanges, applicationStatusLog } from "../db/schema";
import {
  sendStatusSms,
  logQueuedEmails,
  isStopReply,
  optOutApplicantsByPhone,
  applyDeliveryReceipt,
  listApplicantMessages,
} from "../messaging/applicantMessages";

const router = Router();

// Put back every column a failed PATCH changed, so the application is left
// exactly as it was and the admin can simply retry.
async function revertApplicationUpdate(
  id: string,
  current: Record<string, any>,
  updatePayload: Record<string, any>
) {
  const revert: Record<string, any> = {};
  for (const key of Object.keys(updatePayload)) {
    revert[key] = current[key] ?? null;
  }
  await db.update(applications).set(revert as any).where(eq(applications.id, id));
  if ("status" in updatePayload && updatePayload.status !== current.status) {
    await logStatusChangesSafely([
      {
        applicationId: id,
        fromStatus: updatePayload.status,
        toStatus: current.status,
        action: "reverted",
        source: "system",
        note: "The follow-up event could not be sent, so the change was undone.",
      },
    ]);
  }
}

// ─────────────────────────────────────────────
// VALIDATION SCHEMAS
// ─────────────────────────────────────────────
const submitSchema = z.object({
  firstName: z.string().min(1),
  lastName: z.string().min(1),
  email: z.string().email(),
  // Issued by POST /applications/email-challenges/verify (layer 4)
  emailVerificationToken: z.string().max(2000).optional().nullable(),
  phone: z.string().min(7),
  age: z.string().optional(),
  gender: z.string().optional(),
  address: z.string().optional(),
  // Picked from dropdowns on /apply; stored as a state key (utils/state.ts).
  state: z.string().max(100).optional(),
  lga: z.string().max(100).optional(),
  // From /apply?ref=CODE. Not validated here so a bad code can't block the
  // application; normalizeReferralCode() keeps it only if it is valid.
  referralCode: z.string().max(200).optional().nullable(),
  hasID: z.string().optional(),
  businessName: z.string().optional(),
  isCoop: z.string().optional(),
  isCommunityMember: z.string().optional(),
  joinCoop: z.string().optional(),
  educationLevel: z.string().optional(),
  fieldOfStudy: z.string().optional(),
  graduationYear: z.string().optional(),
  institution: z.string().optional(),
  hasGoatExperience: z.string().optional(),
  goatExperienceRating: z.string().optional(),
  ownsGoatFarm: z.string().optional(),
  yearsOperated: z.string().optional(),
  highestAnimals: z.string().optional(),
  isDigitallyLiterate: z.string().optional(),
  digitalLiteracyRating: z.string().optional(),
  internetUsage: z.string().optional(),
  devices: z.array(z.string()).optional(),
  onlineTraining: z.string().optional(),
  platformExperience: z.string().optional(),
  toolConfidence: z.string().optional(),
  isBreadwinner: z.string().optional(),
  hasDependants: z.string().optional(),
  dependantsDetail: z.string().optional(),
  dependantsSchoolAge: z.string().optional(),
  hasDisabledInHousehold: z.string().optional(),
  disabledDetail: z.string().optional(),
  benefitedBefore: z.string().optional(),
  benefitedDetail: z.string().optional(),
  biggestChallenge: z.array(z.string()).optional(),
  whyJoin: z.string().optional(),
  hopesToAchieve: z.string().optional(),
  willingTraceability: z.string().optional(),
  hasAccess: z.array(z.string()).optional(),
  willingChampion: z.string().optional(),
  willingDonate: z.string().optional(),
  committedFullTraining: z.string().optional(),
  trainingSiteId: z.string().max(100).optional(),
  financiallyAbleToConvey: z.string().optional(),
  reference1: z.string().optional(),
  reference2: z.string().optional(),
  understandsCredit: z.boolean().optional(),
  declarationConfirmed: z.boolean().optional(),
  // Ticked on /apply. Stored as the server's time, never a time from the browser.
  // Not required yet: an old cached form may not send it (see the warning below).
  agreesToDataProcessing: z.boolean().optional(),
  refereeDeclarationConfirmed: z.boolean().optional(),
  referee1Name: z.string().optional(),
  referee1Phone: z.string().optional(),
  referee1Relationship: z.string().optional(),
  referee1Email: z.string().optional(),
  referee2Name: z.string().optional(),
  referee2Phone: z.string().optional(),
  referee2Relationship: z.string().optional(),
  referee2Email: z.string().optional(),
  cohortId: z.string().uuid().optional().nullable().or(z.literal("")),
  desiredRoleOption1: z.string().optional(),
  desiredRoleOption2: z.string().optional(),
  // Old browser-side upload fields. No longer accepted (see the check in POST /);
  // kept in the schema only so an old cached page gets a clear message.
  idDocument: z.string().optional(),
  idDocumentUrl: z.string().optional(),
  // Id returned by POST /applications/id-document.
  idDocumentId: z.string().uuid().optional().nullable().or(z.literal("")),
  idType: z.string().optional(),
  idFilename: z.string().optional(),
  idMimeType: z.string().optional(),
});

type ApplicationStatus = "pending" | "shortlisted" | "approved" | "rejection_review" | "rejected" | "archived";

const updateSchema = z.object({
  status: z
    .enum([
      "pending",
      "shortlisted",
      "approved",
      "rejection_review",
      "rejected",
      "archived",
    ])
    .optional(),
  cohortId: z.string().uuid().optional().nullable().or(z.literal("")),
  groupId: z.string().uuid().optional().nullable().or(z.literal("")),
  reviewedBy: z.string().uuid().optional().nullable().or(z.literal("")),
  reviewNotes: z.string().optional().nullable(),
  rejectionReason: z.string().optional().nullable(),
  approvedRole: z.string().optional().nullable(),
  kycStatus: z.string().optional().nullable(),
  kycRejectionReason: z.string().optional().nullable(),
  // For fixing rows on the state backfill's manual-review list. "" or null clears.
  state: z.string().max(100).optional().nullable(),
  lga: z.string().max(100).optional().nullable(),
  // The updatedAt the admin page loaded. If the application was saved since,
  // the PATCH is refused (409) instead of overwriting someone else's change.
  // Not stored. Optional, so older pages keep working.
  expectedUpdatedAt: z.string().datetime({ offset: true }).optional(),
});

// updated_at is stored as UTC wall time (Drizzle writes ISO strings); the page
// has it at millisecond precision, so compare at that precision.
function sameUpdatedAt(iso: string) {
  return sql`date_trunc('milliseconds', ${applications.updatedAt}) = (${iso}::timestamptz AT TIME ZONE 'UTC')`;
}

const allowedTransitions: Record<string, string[]> = {
  pending: ["pending", "shortlisted", "approved", "rejection_review", "rejected", "archived"],
  shortlisted: ["pending", "shortlisted", "approved", "rejection_review", "rejected", "archived"],
  rejection_review: ["pending", "shortlisted", "approved", "rejection_review", "rejected", "archived"],
  approved: ["pending", "shortlisted", "approved", "rejection_review", "rejected", "archived"],
  rejected: ["pending", "shortlisted", "approved", "rejection_review", "rejected", "archived"],
  archived: ["pending", "shortlisted", "approved", "rejection_review", "rejected", "archived"],
};

// ─────────────────────────────────────────────
// AUTOMATED SELECTION CRITERIA ENGINE (v2.2.2): see utils/shortlistRules.ts
// ─────────────────────────────────────────────




function parseLegacyReference(refText: string | undefined): { fullName: string; phone: string; relationship?: string } {
  if (!refText) return { fullName: "Referee", phone: "" };
  const phoneMatch = refText.match(/(\+?234[789][01]\d{8}|0[789][01]\d{8}|[789][01]\d{8})/);
  const phone = phoneMatch ? phoneMatch[0] : "";
  const parts = refText.split(/[,;\n]/).map((s: string) => s.trim()).filter(Boolean);
  const fullName = parts[0] && parts[0] !== phone ? parts[0] : "Referee";
  const relationship = parts.length > 2 ? parts[2] : (parts.length > 1 && !parts[1].match(/\d/) ? parts[1] : undefined);
  return { fullName, phone, relationship };
}

// ─────────────────────────────────────────────
// EMAIL VERIFICATION (public) — layer 4
// Declared before the other routes so nothing else can match these paths.
// ─────────────────────────────────────────────
const emailOnlySchema = z.object({ email: z.string().email().max(255) });

// GET /applications/email-challenges/config — lets the form know whether
// verification is enforced, so the website follows the env switch.
router.get("/email-challenges/config", (_req: Request, res: Response) => {
  return res.json({ required: isApplicationEmailVerificationRequired() });
});

// POST /applications/email-challenges — email a 6-digit code
router.post("/email-challenges", async (req: Request, res: Response) => {
  const parsed = emailOnlySchema.safeParse(req.body);
  if (!parsed.success) {
    return res.status(400).json({ error: "Please enter a valid email address.", field: "email" });
  }
  try {
    const check = await checkEmailAddress(parsed.data.email);
    if (!check.ok) return res.status(400).json({ error: check.message, field: "email", code: check.code });

    // Tell people who already applied now, not after they fill in the whole form.
    const [existing] = await db
      .select({ id: applications.id })
      .from(applications)
      .where(eq(sql`LOWER(${applications.email})`, check.email))
      .limit(1);
    if (existing) {
      return res.status(409).json({ error: "An application with this email address already exists.", field: "email" });
    }

    const result = await issueApplicationEmailCode(check.email, req.ip || "");
    if (!result.ok) return res.status(result.status).json({ error: result.error, field: "email", code: result.code });
    return res.json({ success: true, message: "We've sent a 6-digit code to your email address.", expiresInMinutes: 10 });
  } catch (err) {
    console.error("[POST /applications/email-challenges] error:", err);
    return res.status(500).json({ error: "Could not send a verification code. Please try again." });
  }
});

// POST /applications/email-challenges/verify — check the code, return a token
router.post("/email-challenges/verify", async (req: Request, res: Response) => {
  const parsed = z
    .object({ email: z.string().email().max(255), code: z.string().trim().regex(/^\d{6}$/, "Enter the 6-digit code.") })
    .safeParse(req.body);
  if (!parsed.success) {
    return res.status(400).json({ error: parsed.error.issues[0]?.message || "Enter the 6-digit code.", field: "code" });
  }
  try {
    const result = await verifyApplicationEmailCode(parsed.data.email.trim().toLowerCase(), parsed.data.code);
    if (!result.ok) return res.status(result.status).json({ error: result.error, field: "code", code: result.code });
    return res.json({ success: true, emailVerificationToken: result.token });
  } catch (err) {
    console.error("[POST /applications/email-challenges/verify] error:", err);
    return res.status(500).json({ error: "Could not check the code. Please try again." });
  }
});

router.post("/", async (req: Request, res: Response) => {
  const parsed = submitSchema.safeParse(req.body);
  if (parsed.success && parsed.data.financiallyAbleToConvey?.trim().toLowerCase() === "no") {
    return res.status(400).json({
      error:
        "Applicants must be able to pay for their own daily transport to the training site. You cannot apply if you are unable to.",
    });
  }
  if (!parsed.success) {
    const flattened = parsed.error.flatten();
    const fieldErrs = Object.entries(flattened.fieldErrors)
      .map(([field, errs]) => `${field}: ${Array.isArray(errs) ? errs.join(", ") : errs}`)
      .join("; ");
    const errorMsg = fieldErrs ? `Validation error on form (${fieldErrs})` : "Invalid application details.";
    return res.status(400).json({ error: errorMsg, details: flattened });
  }

  try {
    // ── EMAIL CHECKS ──
    // Layers 1 and 3: the address must be able to receive mail and not be disposable.
    const emailCheck = await checkEmailAddress(parsed.data.email);
    if (!emailCheck.ok) {
      return res.status(400).json({ error: emailCheck.message, field: "email", code: emailCheck.code });
    }
    // Layer 4: proof the applicant controls the address (switched on by env).
    if (
      isApplicationEmailVerificationRequired() &&
      !isValidApplicationEmailToken(parsed.data.emailVerificationToken, emailCheck.email)
    ) {
      return res.status(400).json({
        error: "Please verify your email address before submitting. Your verification may have expired — request a new code on the first step.",
        field: "email",
        code: "EMAIL_NOT_VERIFIED",
      });
    }

    // ── MANDATORY REFEREE DECLARATION CHECK ──
    if (!parsed.data.refereeDeclarationConfirmed) {
      return res.status(400).json({
        error: "You must confirm that your referees have been informed and consent to being contacted before submitting your application.",
        code: "DECLARATION_REQUIRED",
      });
    }

    // ── ID DOCUMENT ──
    // Only an id issued by POST /applications/id-document is accepted. URLs or
    // base64 sent by the browser (the old Cloudinary flow) are refused.
    const idDocumentId = parsed.data.idDocumentId || null;
    if (!idDocumentId && (parsed.data.idDocument || parsed.data.idDocumentUrl)) {
      return res.status(400).json({
        error: "This page is out of date. Please refresh the page and submit your application again.",
        code: "ID_UPLOAD_OUTDATED",
      });
    }
    let idDocumentMeta: { id: string; mimeType: string } | null = null;
    if (idDocumentId) {
      idDocumentMeta = await findAttachableIdDocument(idDocumentId);
      if (!idDocumentMeta) {
        return res.status(400).json({
          error: "Your ID upload has expired or is not valid. Please upload your ID document again.",
          code: "ID_UPLOAD_INVALID",
        });
      }
    }

    // ── EXTRACT REFEREES & RUN FRAUD GATES ──
    const ref1 = {
      fullName: (parsed.data.referee1Name || parseLegacyReference(parsed.data.reference1).fullName || "Referee 1").trim(),
      phone: (parsed.data.referee1Phone || parseLegacyReference(parsed.data.reference1).phone || "").trim(),
      email: parsed.data.referee1Email?.trim() || undefined,
      relationship: (parsed.data.referee1Relationship || parseLegacyReference(parsed.data.reference1).relationship || "Reference").trim(),
    };
    const ref2 = {
      fullName: (parsed.data.referee2Name || parseLegacyReference(parsed.data.reference2).fullName || "Referee 2").trim(),
      phone: (parsed.data.referee2Phone || parseLegacyReference(parsed.data.reference2).phone || "").trim(),
      email: parsed.data.referee2Email?.trim() || undefined,
      relationship: (parsed.data.referee2Relationship || parseLegacyReference(parsed.data.reference2).relationship || "Reference").trim(),
    };

    const targetCohortId = parsed.data.cohortId && parsed.data.cohortId.trim() !== "" ? parsed.data.cohortId : null;
    const fraudGateResult = await refereeVerificationService.validateFraudGates(
      parsed.data.phone,
      ref1.phone,
      ref2.phone,
      targetCohortId
    );

    if (!fraudGateResult.valid) {
      return res.status(400).json({
        error: fraudGateResult.error,
        code: fraudGateResult.code,
      });
    }

    // Duplicate email check
    const [dupEmail] = await db
      .select({ id: applications.id })
      .from(applications)
      .where(eq(sql`LOWER(${applications.email})`, parsed.data.email.toLowerCase()))
      .limit(1);
    if (dupEmail) {
      return res.status(409).json({ error: "An application with this email address already exists." });
    }

    // Duplicate phone check
    const [dupPhone] = await db
      .select({ id: applications.id })
      .from(applications)
      .where(and(eq(applications.phone, parsed.data.phone), eq(applications.isDeleted, false)))
      .limit(1);
    if (dupPhone) {
      return res.status(409).json({ error: "An application with this phone number already exists." });
    }

    // Duplicate name check (flag for reviewer visibility rather than hard-rejecting distinct applicants)
    const fNameLower = parsed.data.firstName.toLowerCase();
    const lNameLower = parsed.data.lastName.toLowerCase();
    const [dupName] = await db
      .select({ id: applications.id })
      .from(applications)
      .where(
        and(
          eq(applications.isDeleted, false),
          sql`(LOWER(${applications.firstName}) = ${fNameLower} AND LOWER(${applications.lastName}) = ${lNameLower}) OR 
              (LOWER(${applications.firstName}) = ${lNameLower} AND LOWER(${applications.lastName}) = ${fNameLower})`
        )
      )
      .limit(1);
    const hasNameMatch = Boolean(dupName);

    if (parsed.data.agreesToDataProcessing !== true) {
      console.warn("[POST /applications] No data-processing consent sent (old form?); saved without a consent time.");
    }

    if (parsed.data.referralCode && !normalizeReferralCode(parsed.data.referralCode)) {
      console.warn("[POST /applications] Invalid referral code ignored (application saved without one).");
    }

    const shortlistResult = evaluateShortlist(parsed.data, "submission");
    const passesAutoShortlist = shortlistResult.passed;
    const calculatedStatus: ApplicationStatus = passesAutoShortlist ? "shortlisted" : "pending";

    const {
      idDocument: _legacyIdDocument,
      idDocumentUrl: _legacyIdDocumentUrl,
      idDocumentId: _idDocumentId,
      idFilename: _clientIdFilename,
      idMimeType: _clientIdMimeType,
      emailVerificationToken: _emailVerificationToken, // checked above; never stored
      ...cleanParsedData
    } = parsed.data;
    const hasDocFile = Boolean(idDocumentMeta);

    // Our own id, so the upload can be claimed before the row is inserted.
    const newApplicationId = uuidv4();

    const data = {
      ...cleanParsedData,
      id: newApplicationId,
      cohortId: targetCohortId || undefined,
      status: calculatedStatus,
      reviewNotes: hasNameMatch
        ? "Note: Another applicant with the same or inverted name exists. Verified unique email & phone."
        : undefined,
      refereeDeclarationConfirmed: true,
      refereeDeclarationTimestamp: new Date(),
      refereeVerificationStatus: "in_progress",
      devices: parsed.data.devices ? JSON.stringify(parsed.data.devices) : undefined,
      biggestChallenge: parsed.data.biggestChallenge ? JSON.stringify(parsed.data.biggestChallenge) : undefined,
      hasAccess: parsed.data.hasAccess ? JSON.stringify(parsed.data.hasAccess) : undefined,
      idDocumentId: idDocumentMeta?.id,
      idType: parsed.data.idType || (parsed.data.hasID && parsed.data.hasID !== "No" ? parsed.data.hasID : undefined),
      idFilename: hasDocFile ? `id-document.${idDocumentExt(idDocumentMeta!.mimeType)}` : undefined,
      idMimeType: idDocumentMeta?.mimeType,
      idUploadedAt: hasDocFile ? new Date() : undefined,
      // "Other" or an unknown value is stored as null and shows up for manual review.
      state: normalizeState(parsed.data.state) ?? undefined,
      lga: cleanLga(parsed.data.lga) ?? undefined,
      referralCode: normalizeReferralCode(parsed.data.referralCode) ?? undefined,
      dataProcessingConsentAt: parsed.data.agreesToDataProcessing === true ? new Date() : undefined,
      shortlistScore: shortlistResult.score,
      shortlistReasons: shortlistResult,
      shortlistEvaluatedAt: new Date(),
    };

    // Claim the upload first: an id can only ever be attached to one application.
    if (idDocumentMeta) {
      const claimed = await claimIdDocument(idDocumentMeta.id, newApplicationId);
      if (!claimed) {
        return res.status(400).json({
          error: "Your ID upload has expired or is not valid. Please upload your ID document again.",
          code: "ID_UPLOAD_INVALID",
        });
      }
    }

    let application: typeof applications.$inferSelect;
    try {
      [application] = await db
        .insert(applications)
        .values(data)
        .returning();
    } catch (insertErr) {
      if (idDocumentMeta) {
        await releaseIdDocument(idDocumentMeta.id, newApplicationId).catch((e) =>
          console.error("[POST /applications] Could not release ID upload:", e?.message || e)
        );
      }
      throw insertErr;
    }

    await logStatusChangesSafely([
      { applicationId: application.id, fromStatus: null, toStatus: application.status, action: "created", source: "submit" },
    ]);

    // Initiate automated referee verification
    try {
      await refereeVerificationService.initiateRefereeVerification(
        application.id,
        `${application.firstName} ${application.lastName}`,
        ref1,
        ref2
      );
    } catch (refErr) {
      console.error("[POST /applications] Referee verification initiation error:", refErr);
    }

    try {
      await publishEvent("application.submitted", {
        applicationId: application.id,
        email: application.email,
        firstName: application.firstName,
        lastName: application.lastName,
        phone: application.phone,
        submittedAt: application.submittedAt.toISOString(),
      });

      if (calculatedStatus === "shortlisted") {
        await publishEvent("application.shortlisted", {
          applicationId: application.id,
          email: application.email,
          firstName: application.firstName,
          lastName: application.lastName,
          isAutomated: true,
        });
      }
    } catch (eventErr) {
      console.error("[POST /applications] Non-fatal event publishing error:", eventErr);
    }

    return res.status(201).json({
      message: passesAutoShortlist
        ? "Application submitted and automatically shortlisted based on criteria."
        : "Application submitted successfully and is currently under review.",
      id: application.id,
      status: application.status,
    });
  } catch (err: any) {
    if (err?.code === "23505" || err?.message?.includes("unique")) {
      return res.status(409).json({ error: "An application with this email or phone number already exists." });
    }
    console.error("[POST /applications Error]:", err);
    return res.status(500).json({ error: "Failed to submit application" });
  }
});

// ─────────────────────────────────────────────
// AUTO-SHORTLIST BATCH RUNNER (Optimized projection & batch update)
//
// Default: one batch of up to 200 pending applications per run, as before.
// AUTO_SHORTLIST_FULL_SCAN=true: every pending application, oldest first, in
// batches of 200 (at most AUTO_SHORTLIST_MAX_BATCHES per run). Turn it on only
// after checking the backfill report ("pending but passing"): it can shortlist
// many waiting applicants at once, and each gets the shortlisted email.
// ─────────────────────────────────────────────
const AUTO_SHORTLIST_MAX_BATCHES = 50;

export async function runAutoShortlistCheck(batchLimit = 200) {
  if (process.env.AUTO_SHORTLIST_FULL_SCAN !== "true") {
    const r = await runAutoShortlistBatch(batchLimit, null, false);
    return { totalPendingScanned: r.scanned, automaticallyShortlistedCount: r.shortlisted };
  }

  let after: { ts: string; id: string } | null = null;
  let scanned = 0;
  let shortlisted = 0;
  for (let i = 0; i < AUTO_SHORTLIST_MAX_BATCHES; i++) {
    const r: Awaited<ReturnType<typeof runAutoShortlistBatch>> = await runAutoShortlistBatch(batchLimit, after, true);
    scanned += r.scanned;
    shortlisted += r.shortlisted;
    if (r.scanned < batchLimit || !r.last) break;
    after = r.last;
  }
  return { totalPendingScanned: scanned, automaticallyShortlistedCount: shortlisted };
}

async function runAutoShortlistBatch(
  batchLimit: number,
  after: { ts: string; id: string } | null,
  ordered: boolean
): Promise<{ scanned: number; shortlisted: number; last: { ts: string; id: string } | null }> {
  try {
    let query = db
      .select({
        id: applications.id,
        email: applications.email,
        firstName: applications.firstName,
        lastName: applications.lastName,
        age: applications.age,
        address: applications.address,
        whyJoin: applications.whyJoin,
        dependantsDetail: applications.dependantsDetail,
        isBreadwinner: applications.isBreadwinner,
        hasDependants: applications.hasDependants,
        educationLevel: applications.educationLevel,
        fieldOfStudy: applications.fieldOfStudy,
        devices: applications.devices,
        isDigitallyLiterate: applications.isDigitallyLiterate,
        internetUsage: applications.internetUsage,
        ownsGoatFarm: applications.ownsGoatFarm,
        hasGoatExperience: applications.hasGoatExperience,
        goatExperienceRating: applications.goatExperienceRating,
        committedFullTraining: applications.committedFullTraining,
        declarationConfirmed: applications.declarationConfirmed,
        isCoop: applications.isCoop,
        isCommunityMember: applications.isCommunityMember,
        biggestChallenge: applications.biggestChallenge,
        hasAccess: applications.hasAccess,
        shortlistEvaluatedAt: applications.shortlistEvaluatedAt,
        // Keyset cursor at full precision (full scan only).
        cursorTs: sql<string>`${applications.submittedAt}::text`,
      })
      .from(applications)
      .where(
        and(
          eq(applications.status, "pending"),
          eq(applications.isDeleted, false),
          // Never undo an admin's decision: once an admin has changed an
          // application (e.g. moved it back to pending), this check leaves it alone.
          isNull(applications.reviewedBy),
          after ? sql`(${applications.submittedAt}, ${applications.id}) > (${after.ts}::timestamp, ${after.id}::uuid)` : undefined
        )
      )
      .$dynamic();
    if (ordered) query = query.orderBy(asc(applications.submittedAt), asc(applications.id));
    const activePendingApplications = await query.limit(batchLimit);

    if (activePendingApplications.length === 0) {
      return { scanned: 0, shortlisted: 0, last: null };
    }
    const lastRow = activePendingApplications[activePendingApplications.length - 1];
    let shortlistedCount = 0;

    const qualifying: typeof activePendingApplications = [];

    for (const app of activePendingApplications) {
      const result = evaluateShortlist({ ...app, devices: parseJsonArray(app.devices) }, "scheduled_check");

      // Record the reasons once per application (not on every 10-minute run).
      if (!app.shortlistEvaluatedAt) {
        await db
          .update(applications)
          .set({ shortlistScore: result.score, shortlistReasons: result, shortlistEvaluatedAt: new Date() })
          .where(eq(applications.id, app.id));
      }

      if (result.passed) {
        qualifying.push(app);
      }
    }

    if (qualifying.length > 0) {
      const qualifyingIds = qualifying.map((q) => q.id);
      // Only rows still pending and untouched by an admin; the log lists exactly those.
      const changed = await db.transaction(async (tx) => {
        const rows = await tx
          .update(applications)
          .set({ status: "shortlisted" as any, updatedAt: new Date() })
          .where(
            and(
              inArray(applications.id, qualifyingIds),
              eq(applications.status, "pending"),
              isNull(applications.reviewedBy)
            )
          )
          .returning({ id: applications.id });
        await logStatusChanges(
          tx,
          rows.map((r) => ({
            applicationId: r.id,
            fromStatus: "pending",
            toStatus: "shortlisted",
            action: "status_change" as const,
            source: "auto_shortlist" as const,
          }))
        );
        return new Set(rows.map((r) => r.id));
      });
      shortlistedCount = changed.size;

      for (const app of qualifying.filter((q) => changed.has(q.id))) {
        publishEvent("application.shortlisted", {
          applicationId: app.id,
          email: app.email,
          firstName: app.firstName,
          lastName: app.lastName,
          isAutomatedBatchMigration: true,
        }).catch((e) => console.error("[Auto-shortlist event error]:", e));
      }
    }

    return {
      scanned: activePendingApplications.length,
      shortlisted: shortlistedCount,
      last: { ts: lastRow.cursorTs, id: lastRow.id },
    };
  } catch (err) {
    console.error("[Auto Shortlist Check Error]:", err);
    throw err;
  }
}

// ─────────────────────────────────────────────
// POST /applications/auto-shortlist-existing (Batch Migration Endpoint)
// ─────────────────────────────────────────────
router.post("/auto-shortlist-existing", async (_req: Request, res: Response) => {
  try {
    const result = await runAutoShortlistCheck();
    return res.json({
      message: "Batch process completed successfully",
      ...result,
    });
  } catch (err) {
    return res.status(500).json({ error: "Failed to process retroactive application updates" });
  }
});

// ─────────────────────────────────────────────
// GET /applications — Admin Only View List (Paginated)
// ─────────────────────────────────────────────
// Every track name in use, for the list's track filter. Cached briefly: it
// scans the table and rarely changes.
let trackOptionsCache: { at: number; values: string[] } | null = null;
async function loadTrackOptions(): Promise<string[]> {
  if (trackOptionsCache && Date.now() - trackOptionsCache.at < 5 * 60 * 1000) return trackOptionsCache.values;
  try {
    const result: any = await db.execute(sql`
      SELECT DISTINCT TRIM(t) AS t FROM (
        SELECT desired_role_option1 AS t FROM applications WHERE is_deleted = false
        UNION SELECT desired_role_option2 FROM applications WHERE is_deleted = false
        UNION SELECT approved_role FROM applications WHERE is_deleted = false
      ) tracks
      WHERE t IS NOT NULL AND TRIM(t) <> ''
      ORDER BY 1
      LIMIT 200
    `);
    const values = ((result?.rows ?? result ?? []) as any[]).map((r) => String(r.t));
    trackOptionsCache = { at: Date.now(), values };
    return values;
  } catch (err) {
    console.error("[GET /applications] track options error:", err);
    return trackOptionsCache?.values ?? [];
  }
}

router.get("/", async (req: Request, res: Response) => {
  try {
    const { page, limit } = req.query;

    const p = Math.max(1, parseInt(String(page || 1), 10) || 1);
    const l = Math.min(200, Math.max(1, parseInt(String(limit || 50), 10) || 50));
    const offset = (p - 1) * l;

    // All filters in the database (utils/applicationFilters.ts); the export uses the same ones.
    const built = buildApplicationFilters(req.query as Record<string, unknown>);
    if (!built.ok) return res.status(400).json({ error: built.error });
    const filters = built.filters;

    const whereClause = and(...withStatus(filters));
    const baseWhereClause = and(...filters.base);

    const [countRes] = await db
      .select({ total: count() })
      .from(applications)
      .where(whereClause);

    const total = Number(countRes?.total || 0);

    // Grouped status counts for tabs (matching active search filters)
    const statusCountRows = await db
      .select({ status: applications.status, count: count() })
      .from(applications)
      .where(baseWhereClause)
      .groupBy(applications.status);

    const statusCounts: Record<string, number> = { all: 0 };
    let grandTotal = 0;
    statusCountRows.forEach((r) => {
      const c = Number(r.count || 0);
      if (r.status) {
        statusCounts[r.status] = c;
      }
      grandTotal += c;
    });
    statusCounts.all = grandTotal;

    const pageRows = await db
      .select()
      .from(applications)
      .where(whereClause)
      .orderBy(
        ...(filters.ogbomosoFirst ? [desc(ogbomosoSql)] : []),
        asc(applications.submittedAt),
        asc(applications.id)
      )
      .limit(l)
      .offset(offset);

    const parsedRows = pageRows.map(parseArrayFields);

    return res.json({
      applications: parsedRows,
      data: parsedRows,
      total,
      page: p,
      limit: l,
      totalPages: Math.ceil(total / l),
      statusCounts,
      trackOptions: await loadTrackOptions(),
    });
  } catch (err) {
    console.error("[GET /applications] Drizzle query error, using raw fallback:", err);
    try {
      const rawRes: any = await db.execute(sql`SELECT * FROM applications WHERE is_deleted = false ORDER BY submitted_at ASC LIMIT 50`);
      const rows = (rawRes?.rows || rawRes || []) as any[];
      const parsedRows = rows.map(parseArrayFields);
      return res.json({
        applications: parsedRows,
        data: parsedRows,
        total: parsedRows.length,
        page: 1,
        limit: 50,
        totalPages: 1,
      });
    } catch (fallbackErr) {
      console.error("[GET /applications] fallback error:", fallbackErr);
      return res.status(500).json({ error: "Failed to fetch applications" });
    }
  }
});

// ─────────────────────────────────────────────
// ADMIN — Analytics
// GET /applications/admin/analytics
// Returns counts by status, counts by cohort, and recent daily submission trends
// ─────────────────────────────────────────────
router.get("/admin/analytics", async (req: Request, res: Response) => {
  try {
    // Counts by status
    const byStatus = await db
      .select({ status: applications.status, count: count() })
      .from(applications)
      .where(eq(applications.isDeleted, false))
      .groupBy(applications.status);

    // Counts by cohort (cohortId may be null)
    const byCohort = await db
      .select({ cohortId: applications.cohortId, count: count() })
      .from(applications)
      .where(eq(applications.isDeleted, false))
      .groupBy(applications.cohortId);

    // Daily submissions for the last 30 days
    const daily = await db
      .select({ date: sql<string>`TO_CHAR(${applications.submittedAt}::date, 'YYYY-MM-DD')`, count: count() })
      .from(applications)
      .where(and(eq(applications.isDeleted, false), sql`${applications.submittedAt} >= (CURRENT_DATE - INTERVAL '30 days')`))
      .groupBy(sql`1`)
      .orderBy(sql`1`);

    return res.json({ byStatus, byCohort, daily });
  } catch (err) {
    console.error("[GET /applications/admin/analytics] error:", err);
    return res.status(500).json({ error: "Failed to fetch analytics" });
  }
});

// ─────────────────────────────────────────────
// ADMIN — Referral counts
// GET /applications/referrals/summary?from=YYYY-MM-DD&to=YYYY-MM-DD
// One row per referral code: link opens, unique visitors, applications per
// status, qualifying applicants and commission (utils/referralStats.ts).
// Applications filter on submitted_at, opens on when the link was opened;
// "to" is inclusive. Codes and counts only, no personal data.
// ─────────────────────────────────────────────
router.get("/referrals/summary", async (req: Request, res: Response) => {
  const role = String(req.headers["x-user-role"] || "").toLowerCase();
  if (role !== "admin") {
    return res.status(403).json({ error: "Only admins can view referral counts." });
  }

  const DATE = /^\d{4}-\d{2}-\d{2}$/;
  const from = typeof req.query.from === "string" && req.query.from ? req.query.from : null;
  const to = typeof req.query.to === "string" && req.query.to ? req.query.to : null;
  if ((from && !DATE.test(from)) || (to && !DATE.test(to))) {
    return res.status(400).json({ error: "from and to must be dates in the form YYYY-MM-DD." });
  }

  try {
    const codes = await referralStats({ from, to, codes: null });
    res.set("Cache-Control", "no-store");
    return res.json({ from, to, codes, commission: publicCommission() });
  } catch (err) {
    console.error("[GET /applications/referrals/summary] error:", err);
    return res.status(500).json({ error: "Failed to load referral counts" });
  }
});

// ─────────────────────────────────────────────
// GET /applications/status/:status
// ─────────────────────────────────────────────
router.get("/status/:status", async (req: Request, res: Response) => {
  const validStatuses = [
    "pending",
    "shortlisted",
    "approved",
    "rejection_review",
    "rejected",
    "archived",
  ];

  if (!validStatuses.includes(req.params.status)) {
    return res.status(400).json({ error: "Invalid status" });
  }

  // Paginated (it used to return every row): ?page= (from 1) and ?limit=
  // (default 200, at most 500). Still a plain array; the total is in the
  // X-Total-Count header.
  const page = Math.max(1, parseInt(String(req.query.page || 1), 10) || 1);
  const limit = Math.min(500, Math.max(1, parseInt(String(req.query.limit || 200), 10) || 200));
  const where = and(eq(applications.status, req.params.status as any), eq(applications.isDeleted, false));

  try {
    const [{ total }] = await db.select({ total: count() }).from(applications).where(where);
    const result = await db
      .select()
      .from(applications)
      .where(where)
      .orderBy(asc(applications.submittedAt), asc(applications.id))
      .limit(limit)
      .offset((page - 1) * limit);

    res.set("X-Total-Count", String(Number(total || 0)));
    res.set("Access-Control-Expose-Headers", "X-Total-Count");
    return res.json(result.map(parseArrayFields));
  } catch (err) {
    console.error("[GET /applications/status] error:", err);
    return res.status(500).json({ error: "Failed to fetch applications" });
  }
});

// ─────────────────────────────────────────────
// GET /applications/:id
// ─────────────────────────────────────────────
router.get("/:id", async (req: Request, res: Response) => {
  try {
    const [application] = await db
      .select()
      .from(applications)
      .where(
        and(
          eq(applications.id, req.params.id),
          eq(applications.isDeleted, false)
        )
      )
      .limit(1);

    if (!application)
      return res.status(404).json({ error: "Application not found" });

    // Who changed the status, and when (utils/statusLog.ts). Newest first.
    let statusHistory: unknown[] = [];
    try {
      statusHistory = await db
        .select({
          fromStatus: applicationStatusLog.fromStatus,
          toStatus: applicationStatusLog.toStatus,
          action: applicationStatusLog.action,
          source: applicationStatusLog.source,
          actorId: applicationStatusLog.actorId,
          actorEmail: applicationStatusLog.actorEmail,
          actorRole: applicationStatusLog.actorRole,
          note: applicationStatusLog.note,
          createdAt: applicationStatusLog.createdAt,
        })
        .from(applicationStatusLog)
        .where(eq(applicationStatusLog.applicationId, application.id))
        .orderBy(desc(applicationStatusLog.createdAt))
        .limit(50);
    } catch (historyErr) {
      console.error("[GET /applications/:id] status history error:", historyErr);
    }

    // Training site changes made on the verification page (migration 0029). Newest first.
    let siteChanges: unknown[] = [];
    try {
      siteChanges = await db
        .select({
          id: applicationSiteChanges.id,
          oldSiteId: applicationSiteChanges.oldSiteId,
          newSiteId: applicationSiteChanges.newSiteId,
          changedById: applicationSiteChanges.changedById,
          changedByEmail: applicationSiteChanges.changedByEmail,
          changedByRole: applicationSiteChanges.changedByRole,
          note: applicationSiteChanges.note,
          createdAt: applicationSiteChanges.createdAt,
        })
        .from(applicationSiteChanges)
        .where(eq(applicationSiteChanges.applicationId, application.id))
        .orderBy(desc(applicationSiteChanges.createdAt))
        .limit(50);
    } catch (siteErr) {
      console.error("[GET /applications/:id] site changes error:", siteErr);
    }

    return res.json({ ...parseArrayFields(application), statusHistory, siteChanges });
  } catch (err) {
    console.error("[GET /applications/:id] error, running fallback:", err);
    try {
      const rawRes: any = await db.execute(sql`SELECT * FROM applications WHERE id = ${req.params.id} AND is_deleted = false LIMIT 1`);
      const rows = (rawRes?.rows || rawRes || []) as any[];
      if (!rows || rows.length === 0) return res.status(404).json({ error: "Application not found" });
      return res.json(parseArrayFields(rows[0]));
    } catch {
      return res.status(500).json({ error: "Failed to fetch application" });
    }
  }
});


// ─────────────────────────────────────────────
// POST /applications/bulk-email — Send Bulk Email to Applicants
// ─────────────────────────────────────────────
//
// Either { status } (the old form: everyone in one status) or { filters }:
// the same query values the list page sends (state, verification, search…),
// read by the same filter builder, so "send to these" means what the admin sees.
// { dryRun: true } only counts. A real send may carry expectedCount (from the
// dry run); if the number has changed since, nothing is sent (409).
const BULK_EMAIL_MAX = 2000;

router.post("/bulk-email", async (req: Request, res: Response) => {
  const bulkEmailSchema = z
    .object({
      status: z
        .enum(["all", "pending", "shortlisted", "approved", "rejection_review", "rejected", "archived"])
        .optional(),
      filters: z.record(z.string(), z.string().max(200)).optional(),
      subject: z.string().trim().max(200).optional(),
      body: z.string().max(20000).optional(),
      dryRun: z.boolean().optional(),
      expectedCount: z.number().int().min(0).optional(),
    })
    .refine((v) => v.status || v.filters, { message: "Choose who to send to (status or filters)." })
    .refine((v) => v.dryRun || (v.subject && v.subject.length > 0), { message: "Subject is required", path: ["subject"] })
    .refine((v) => v.dryRun || (v.body && v.body.trim().length > 0), { message: "Message body is required", path: ["body"] });

  const parsed = bulkEmailSchema.safeParse(req.body);
  if (!parsed.success) {
    return res.status(400).json({ error: parsed.error.flatten() });
  }

  try {
    const { status, filters, dryRun, expectedCount } = parsed.data;

    // Paging and sort values mean nothing here.
    const query: Record<string, unknown> = filters
      ? Object.fromEntries(Object.entries(filters).filter(([k]) => !["page", "limit", "sort"].includes(k)))
      : { status };
    const built = buildApplicationFilters(query);
    if (!built.ok) return res.status(400).json({ error: built.error });
    const whereClause = and(...withStatus(built.filters));

    const [countRes] = await db.select({ total: count() }).from(applications).where(whereClause);
    const total = Number(countRes?.total || 0);

    if (dryRun) {
      return res.json({ count: total, max: BULK_EMAIL_MAX, filters: built.filters.summary });
    }
    if (total === 0) {
      return res.status(404).json({ error: "No applicants found matching criteria." });
    }
    if (total > BULK_EMAIL_MAX) {
      return res.status(400).json({
        error: `This would email ${total} applicants. The limit is ${BULK_EMAIL_MAX} at a time — narrow the filters (for example by state) and send in parts.`,
        count: total,
      });
    }
    if (expectedCount !== undefined && expectedCount !== total) {
      return res.status(409).json({
        error: `The number of applicants matching these filters has changed (${expectedCount} → ${total}). Nothing was sent. Check the number and send again.`,
        code: "count_changed",
        count: total,
      });
    }

    const subject = parsed.data.subject!;
    const body = parsed.data.body!;
    const targets = await db
      .select({ id: applications.id, email: applications.email, firstName: applications.firstName, lastName: applications.lastName })
      .from(applications)
      .where(whereClause)
      .orderBy(asc(applications.submittedAt), asc(applications.id));

    // Publish event for each target to be processed by notifications service
    const queued: Array<{ applicationId: string; email: string | null }> = [];
    let failed = 0;
    for (const app of targets) {
      try {
        await publishEvent("application.custom_email_requested", {
          applicationId: app.id,
          email: app.email,
          firstName: app.firstName,
          lastName: app.lastName,
          subject,
          body,
        });
        queued.push({ applicationId: app.id, email: app.email });
      } catch (pubErr) {
        failed++;
        console.error(`[POST /applications/bulk-email] Could not queue email for ${app.id}:`, pubErr);
      }
    }

    const batchId = uuidv4();
    try {
      await logQueuedEmails(queued, { template: "bulk_email", subject, batchId, actor: actorFrom(req) });
    } catch (logErr) {
      console.error(`[POST /applications/bulk-email] Emails queued but the message log failed (batch ${batchId}):`, logErr);
    }

    if (queued.length === 0) {
      return res.status(503).json({ error: "The emails could not be queued. Nothing was sent — please try again in a minute." });
    }

    return res.json({
      message: failed
        ? `Bulk email queued for ${queued.length} applicants; ${failed} could not be queued (see the server log).`
        : `Bulk email successfully queued for ${queued.length} applicants.`,
      count: queued.length,
      failed,
      batchId,
    });
  } catch (err) {
    console.error("[POST /applications/bulk-email] error:", err);
    return res.status(500).json({ error: "Failed to dispatch bulk email requests" });
  }
});

// ─────────────────────────────────────────────
// GET /applications/:id/messages — what was sent to this applicant (admin only, via the gateway)
// ─────────────────────────────────────────────
router.get("/:id/messages", async (req: Request, res: Response) => {
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(req.params.id)) {
    return res.status(404).json({ error: "Application not found" });
  }
  try {
    return res.json(await listApplicantMessages(req.params.id));
  } catch (err: any) {
    console.error("[GET /applications/:id/messages] error:", err?.message || err);
    return res.status(500).json({ error: "The message history could not be loaded." });
  }
});

// ─────────────────────────────────────────────
// POST /applications/:id/email & POST /applications/:id/send-email — Send Direct Custom Email
// ─────────────────────────────────────────────
const handleSendEmailRequest = async (req: Request, res: Response) => {
  const emailSchema = z.object({
    subject: z.string().min(1, "Subject is required"),
    body: z.string().min(1, "Message body is required"),
  });

  const parsed = emailSchema.safeParse(req.body);
  if (!parsed.success) {
    return res.status(400).json({ error: parsed.error.flatten() });
  }

  try {
    let application: any = null;
    try {
      const [appRecord] = await db
        .select()
        .from(applications)
        .where(
          and(
            eq(applications.id, req.params.id),
            eq(applications.isDeleted, false)
          )
        )
        .limit(1);
      application = appRecord;
    } catch (dbErr) {
      console.error("[POST /applications/:id/email] Drizzle query failed, using raw fallback:", dbErr);
      const rawRes: any = await db.execute(sql`SELECT * FROM applications WHERE id = ${req.params.id} AND is_deleted = false LIMIT 1`);
      const rows = (rawRes?.rows || rawRes || []) as any[];
      if (rows && rows.length > 0) {
        application = {
          id: rows[0].id,
          email: rows[0].email,
          firstName: rows[0].first_name || rows[0].firstName,
          lastName: rows[0].last_name || rows[0].lastName,
        };
      }
    }

    if (!application) {
      return res.status(404).json({ error: "Application not found" });
    }

    await publishEvent("application.custom_email_requested", {
      applicationId: application.id,
      email: application.email,
      firstName: application.firstName,
      lastName: application.lastName,
      subject: parsed.data.subject,
      body: parsed.data.body,
    });

    try {
      await logQueuedEmails([{ applicationId: application.id, email: application.email }], {
        template: "direct_email",
        subject: parsed.data.subject,
        actor: actorFrom(req),
      });
    } catch (logErr) {
      console.error(`[POST /applications/:id/email] Email queued but the message log failed for ${application.id}:`, logErr);
    }

    return res.json({ message: "Custom email request dispatched successfully" });
  } catch (err) {
    console.error("[POST /applications/:id/email] error:", err);
    return res.status(500).json({ error: "Failed to dispatch email request" });
  }
};

router.post("/:id/email", handleSendEmailRequest);
router.post("/:id/send-email", handleSendEmailRequest);

// ─────────────────────────────────────────────
// PATCH /applications/:id/rescue
// ─────────────────────────────────────────────
router.patch("/:id/rescue", async (req: Request, res: Response) => {
  try {
    const [current] = await db
      .select()
      .from(applications)
      .where(
        and(
          eq(applications.id, req.params.id),
          eq(applications.isDeleted, false)
        )
      )
      .limit(1);

    if (!current)
      return res.status(404).json({ error: "Application not found" });

    if (current.status !== "rejection_review" && current.status !== "rejected") {
      return res.status(400).json({
        error: `Only applications in "rejection_review" or "rejected" status can be rescued. Current status: "${current.status}"`,
      });
    }

    let statusLogId: string | undefined;
    const updated = await db.transaction(async (tx) => {
      const [row] = await tx
        .update(applications)
        .set({
          status: "shortlisted" as any,
          rejectionReason: null,
          rejectedAt: null,
          reviewNotes: req.body.reviewNotes ?? current.reviewNotes,
          updatedAt: new Date(),
        })
        .where(and(eq(applications.id, req.params.id), eq(applications.status, current.status)))
        .returning();
      if (row) {
        [statusLogId] = await logStatusChanges(tx, [
          { applicationId: row.id, fromStatus: current.status, toStatus: "shortlisted", action: "status_change", source: "rescue", ...actorFrom(req) },
        ]);
      }
      return row;
    });
    if (!updated) {
      return res.status(409).json({ error: "This application was just updated by someone else. Please reload it and try again.", code: "stale" });
    }

    try {
      await publishEvent("application.shortlisted", {
        applicationId: updated.id,
        email: updated.email,
        firstName: updated.firstName,
        lastName: updated.lastName,
        rescued: true,
      });
    } catch (pubErr) {
      console.error("[applications-service][rescue] Non-fatal publish error:", pubErr);
    }

    // SMS after the change is saved; never blocks or fails the response.
    sendStatusSms(updated, "shortlisted", statusLogId, actorFrom(req));

    return res.json(parseArrayFields(updated));
  } catch (err: any) {
    console.error("[applications-service][rescue] Error:", err);
    return res.status(500).json({ error: "Failed to rescue application" });
  }
});

const validApplicationColumns = new Set([
  "firstName", "lastName", "email", "phone", "age", "gender", "address",
  "hasID", "idType", "idDocumentUrl", "idFilename", "idMimeType", "idUploadedAt",
  "kycStatus", "kycRejectionReason", "businessName", "isCoop", "isCommunityMember",
  "joinCoop", "educationLevel", "fieldOfStudy", "graduationYear", "institution",
  "hasGoatExperience", "goatExperienceRating", "ownsGoatFarm", "yearsOperated",
  "highestAnimals", "isDigitallyLiterate", "digitalLiteracyRating", "internetUsage",
  "devices", "onlineTraining", "platformExperience", "toolConfidence", "isBreadwinner",
  "hasDependants", "dependantsDetail", "dependantsSchoolAge", "hasDisabledInHousehold",
  "disabledDetail", "benefitedBefore", "benefitedDetail", "biggestChallenge", "whyJoin",
  "hopesToAchieve", "willingTraceability", "hasAccess", "willingChampion", "willingDonate",
  "committedFullTraining", "trainingSiteId", "financiallyAbleToConvey", "reference1", "reference2", "understandsCredit",
  "declarationConfirmed", "desiredRoleOption1", "desiredRoleOption2", "approvedRole",
  "status", "cohortId", "reviewedBy", "reviewNotes", "rejectionReason", "rejectedAt",
  "archivedAt", "isDeleted", "deletedAt", "submittedAt", "updatedAt"
]);

// ─────────────────────────────────────────────
// PATCH /applications/:id — Manual Administrative Updates
// ─────────────────────────────────────────────
router.patch("/:id", async (req: Request, res: Response) => {
  // Log which fields changed, never their values (applications hold personal data)
  console.log(`[PATCH] application ${req.params.id} fields:`, Object.keys(req.body || {}).join(", "));

  const parsed = updateSchema.safeParse(req.body);
  if (!parsed.success) {
    console.log(`[PATCH] validation failed for ${req.params.id}:`, Object.keys(parsed.error.flatten().fieldErrors).join(", "));
    return res.status(400).json({ error: parsed.error.flatten() });
  }

  try {
    const [current] = await db
      .select()
      .from(applications)
      .where(
        and(
          eq(applications.id, req.params.id),
          eq(applications.isDeleted, false)
        )
      )
      .limit(1);

    if (!current)
      return res.status(404).json({ error: "Application not found" });

    const expectedUpdatedAt = parsed.data.expectedUpdatedAt;
    if (expectedUpdatedAt && new Date(expectedUpdatedAt).getTime() !== new Date(current.updatedAt).getTime()) {
      return res.status(409).json({
        error: "This application was changed by someone else since you opened it. Please reload it and try again.",
        code: "stale",
      });
    }

    if (parsed.data.status) {
      const allowed = allowedTransitions[current.status] ?? [];
      if (!allowed.includes(parsed.data.status)) {
        return res.status(400).json({
          error: `Cannot transition from "${current.status}" to "${parsed.data.status}"`,
          allowedTransitions: allowed,
        });
      }
    }

    const targetStatus = parsed.data.status || current.status;
    const wasApproved = current.status === "approved";
    const groupId = parsed.data.groupId;

    // Idempotency guard: block duplicate approval requests if already approved
    if (wasApproved && parsed.data.status === "approved") {
      return res.status(200).json(current);
    }

    const updatePayload: Record<string, any> = {
      updatedAt: new Date(),
    };

    const headerUserId = req.headers["x-user-id"] as string | undefined;
    if (headerUserId) {
      updatePayload.reviewedBy = headerUserId;
    }

    for (const [key, value] of Object.entries(parsed.data)) {
      if (validApplicationColumns.has(key) && value !== undefined) {
        if ((key === "cohortId" || key === "reviewedBy") && value === "") {
          updatePayload[key] = null;
        } else {
          updatePayload[key] = value;
        }
      }
    }

    // State is stored only as a known key, never as free text.
    if (parsed.data.state !== undefined) {
      const raw = parsed.data.state;
      if (raw === null || raw.trim() === "") {
        updatePayload.state = null;
      } else {
        const key = normalizeState(raw);
        if (!key) {
          return res.status(400).json({ error: `Unknown state "${raw.slice(0, 100)}". Use a Nigerian state name, e.g. "Oyo" or "Abuja (FCT)".` });
        }
        updatePayload.state = key;
      }
    }
    if (parsed.data.lga !== undefined) {
      updatePayload.lga = parsed.data.lga === null ? null : cleanLga(parsed.data.lga);
    }

    // Approval enrols the person in a cohort and sends the setup email. Check
    // with user-service first: people from an earlier cohort (finished or not)
    // may not join a new one, and there must be an open cohort to join.
    if (parsed.data.status === "approved") {
      const requestedCohortId =
        "cohortId" in updatePayload ? (updatePayload.cohortId as string | null) : current.cohortId ?? null;
      const check = await checkCohortEligibility(req, current.email, requestedCohortId);

      if (!check.ok) {
        return res.status(503).json({
          error: "Couldn't confirm this applicant's cohort right now. Nothing was changed — please try again in a minute.",
        });
      }
      if (check.previousCohort) {
        return res.status(409).json({
          error: `This applicant was already in ${check.previousCohort.name} and can't be approved into a new cohort.`,
          previousCohort: check.previousCohort,
        });
      }
      if (!check.targetCohort) {
        return res.status(409).json({
          error: "There is no open cohort to enrol this applicant into. Create or open the new cohort first.",
        });
      }
      // Record the cohort they will actually join (closed / Cohort 1 picks are
      // diverted), so applications can be filtered by cohort afterwards.
      updatePayload.cohortId = check.targetCohort.id;
    }

    if (wasApproved && targetStatus === "rejection_review") {
      updatePayload.approvedRole = null;
      updatePayload.cohortId = null;
    }

    if (targetStatus === "rejected") {
      updatePayload.rejectedAt = new Date();
    }
    if (targetStatus === "archived") {
      updatePayload.archivedAt = new Date();
    }

    // Only apply the change if the status is still what we read above. If two
    // admins act at once, the second gets a 409 instead of a duplicate approval
    // (which would create a second user account with a different id).
    // With expectedUpdatedAt (sent by the admin pages), also only if nobody
    // saved anything since the page loaded the application.
    const conditions = [eq(applications.id, req.params.id)];
    if (parsed.data.status) conditions.push(eq(applications.status, current.status));
    if (expectedUpdatedAt) conditions.push(sameUpdatedAt(expectedUpdatedAt));
    const statusChanged = !!parsed.data.status && parsed.data.status !== current.status;

    let statusLogId: string | undefined;
    const updated = await db.transaction(async (tx) => {
      const [row] = await tx
        .update(applications)
        .set(updatePayload as any)
        .where(and(...conditions))
        .returning();
      if (row && statusChanged) {
        [statusLogId] = await logStatusChanges(tx, [
          { applicationId: row.id, fromStatus: current.status, toStatus: row.status, action: "status_change", source: "admin", ...actorFrom(req) },
        ]);
      }
      return row;
    });

    if (!updated && (parsed.data.status || expectedUpdatedAt)) {
      return res.status(409).json({
        error: "This application was just updated by someone else. Please reload it and try again.",
        code: "stale",
      });
    }

    if (!updated)
      return res.status(404).json({ error: "Application not found" });

    if (parsed.data.status && updated.status === "shortlisted") {
      await publishEvent("application.shortlisted", {
        applicationId: updated.id,
        email: updated.email,
        firstName: updated.firstName,
        lastName: updated.lastName,
      });
    }

    // Approval creates the user account and sends the setup email downstream.
    // If the event can't be delivered, undo the status change so the
    // application never sits at "approved" with no account behind it.
    if (parsed.data.status && updated.status === "approved") {
      const userId = uuidv4();
      try {
        await publishEventConfirmed("application.approved", {
          applicationId: updated.id,
          userId,
          email: updated.email,
          firstName: updated.firstName,
          lastName: updated.lastName,
          phone: updated.phone,
          cohortId: updated.cohortId,
          approvedRole: updated.approvedRole,
          gender: updated.gender || undefined,
          age: updated.age || undefined,
          groupId: groupId || undefined,
          physicalSiteId: updated.trainingSiteId || undefined,
        });
      } catch (publishErr) {
        console.error(`[applications-service][PATCH] Approval event failed for ${updated.id}; reverting:`, publishErr);
        await revertApplicationUpdate(updated.id, current, updatePayload).catch((revertErr) =>
          console.error(`[applications-service][PATCH] REVERT FAILED for ${updated.id} — check this application manually:`, revertErr)
        );
        return res.status(503).json({
          error: "The approval could not be completed because the messaging service is unavailable. Nothing was changed — please try again in a minute.",
        });
      }
    }

    if (parsed.data.status && updated.status === "rejection_review") {
      if (wasApproved) {
        // Revoking deactivates the user's account downstream — same rule as approval
        try {
          await publishEventConfirmed("application.revoked", {
            applicationId: updated.id,
            email: updated.email,
          });
        } catch (publishErr) {
          console.error(`[applications-service][PATCH] Revoke event failed for ${updated.id}; reverting:`, publishErr);
          await revertApplicationUpdate(updated.id, current, updatePayload).catch((revertErr) =>
            console.error(`[applications-service][PATCH] REVERT FAILED for ${updated.id} — check this application manually:`, revertErr)
          );
          return res.status(503).json({
            error: "The change could not be completed because the messaging service is unavailable. Nothing was changed — please try again in a minute.",
          });
        }
      }
      await publishEvent("application.rejection_review", {
        applicationId: updated.id,
        email: updated.email,
        firstName: updated.firstName,
        rejectionReason: updated.rejectionReason,
      });
    }

    if (parsed.data.status && updated.status === "rejected") {
      await publishEvent("application.rejected", {
        applicationId: updated.id,
        email: updated.email,
        firstName: updated.firstName,
        rejectionReason: updated.rejectionReason,
      });
    }

    // SMS after the change is saved and its events have gone out (an approval
    // that was reverted above never gets here); never blocks or fails the response.
    if (statusChanged) {
      sendStatusSms(updated, updated.status, statusLogId, actorFrom(req));
    }

    return res.json(parseArrayFields(updated));
  } catch (err: any) {
    console.error("[applications-service][PATCH] Error updating application:", err);
    return res.status(500).json({ error: "Failed to update application" });
  }
});

// ─────────────────────────────────────────────
// DELETE /applications/:id — Soft Delete Archived Nodes
// ─────────────────────────────────────────────
router.delete("/:id", async (req: Request, res: Response) => {
  try {
    const [current] = await db
      .select()
      .from(applications)
      .where(
        and(
          eq(applications.id, req.params.id),
          eq(applications.isDeleted, false)
        )
      )
      .limit(1);

    if (!current)
      return res.status(404).json({ error: "Application not found" });

    if (current.status !== "rejected") {
      return res.status(400).json({
        error: `Cannot delete application with status "${current.status}". Must be "rejected" first.`,
      });
    }

    // Soft delete, recorded in the status log in the same transaction.
    await db.transaction(async (tx) => {
      await tx
        .update(applications)
        .set({
          isDeleted: true,
          deletedAt: new Date(),
          updatedAt: new Date(),
        })
        .where(eq(applications.id, req.params.id));
      await logStatusChanges(tx, [
        { applicationId: current.id, fromStatus: current.status, toStatus: current.status, action: "deleted", source: "admin", ...actorFrom(req) },
      ]);
    });

    await publishEvent("application.deleted", {
      applicationId: current.id,
      email: current.email,
      firstName: current.firstName,
      deletedAt: new Date().toISOString(),
    });

    return res.json({ message: "Application deleted successfully" });
  } catch (err) {
    console.error(err);
    return res.status(500).json({ error: "Failed to delete application" });
  }
});

// ─────────────────────────────────────────────
// HELPER — PARSE JSON ARRAYS & NORMALIZE FIELDS
// ─────────────────────────────────────────────
function parseArrayFields(a: any) {
  if (!a) return a;
  const parseSafe = (val: any) => {
    if (!val) return [];
    if (Array.isArray(val)) return val;
    if (typeof val === "object") return val;
    try {
      return JSON.parse(val);
    } catch {
      return [];
    }
  };

  return {
    ...a,
    devices: parseSafe(a.devices),
    biggestChallenge: parseSafe(a.biggest_challenge || a.biggestChallenge),
    hasAccess: parseSafe(a.has_access || a.hasAccess),
    firstName: a.first_name || a.firstName,
    lastName: a.last_name || a.lastName,
    // Older records only (Cloudinary). New uploads are private: view them via
    // GET /applications/:id/id-document.
    idDocumentUrl: a.id_document_url || a.idDocumentUrl,
    idDocumentId: a.id_document_id || a.idDocumentId || null,
    hasIdDocument: Boolean(a.id_document_id || a.idDocumentId || a.id_document_url || a.idDocumentUrl),
    idType: a.id_type || a.idType,
    idFilename: a.id_filename || a.idFilename,
    idMimeType: a.id_mime_type || a.idMimeType,
    idUploadedAt: a.id_uploaded_at || a.idUploadedAt,
    kycStatus: a.kyc_status || a.kycStatus,
    kycRejectionReason: a.kyc_rejection_reason || a.kycRejectionReason,
  };
}


// ─────────────────────────────────────────────
// REFEREE VERIFICATION & MICRO-FORM ENDPOINTS
// ─────────────────────────────────────────────

// GET /applications/referee-form/:token (Public)
router.get("/referee-form/:token", async (req: Request, res: Response) => {
  try {
    const result = await refereeVerificationService.getMicroForm(req.params.token);
    if (!result.valid) {
      return res.status(result.status || 400).json({ error: result.error });
    }
    return res.json(result.data);
  } catch (err: any) {
    console.error("[GET /referee-form/:token Error]:", err);
    return res.status(500).json({ error: "Failed to retrieve verification form" });
  }
});

// POST /applications/referee-form/:token (Public)
router.post("/referee-form/:token", async (req: Request, res: Response) => {
  try {
    const result = await refereeVerificationService.submitMicroForm(req.params.token, req.body);
    if (!result.success) {
      return res.status(result.status || 400).json({ error: result.message });
    }
    return res.json({ success: true, message: result.message });
  } catch (err: any) {
    console.error("[POST /referee-form/:token Error]:", err);
    return res.status(500).json({ error: "Failed to submit verification form" });
  }
});

// POST /applications/webhooks/messaging (Inbound replies & Delivery receipts)
router.post("/webhooks/messaging", async (req: Request, res: Response) => {
  try {
    const messaging = getMessagingProvider();
    const sigHeader = req.headers["x-webhook-signature"] as string | undefined;

    if (!messaging.verifyWebhookSignature(sigHeader, JSON.stringify(req.body))) {
      return res.status(401).json({ error: "Invalid webhook signature" });
    }

    // Check delivery receipt callback
    const receipt = messaging.parseDeliveryWebhook(req.body);
    if (receipt) {
      // Applicant messages are matched by message id; anything else is a referee message as before.
      if (await applyDeliveryReceipt(receipt)) {
        return res.json({ status: "receipt_processed" });
      }
      await refereeVerificationService.handleDeliveryReceipt(receipt);
      return res.json({ status: "receipt_processed" });
    }

    // Check inbound referee message
    const inbound = messaging.parseInboundWebhook(req.body);
    if (inbound) {
      // STOP also opts the sender out of applicant SMS. The referee handling
      // below runs unchanged (a referee's STOP is recorded there).
      let applicantOptOuts = 0;
      if (isStopReply(inbound.text)) {
        applicantOptOuts = await optOutApplicantsByPhone(inbound.from);
      }
      const outcome = await refereeVerificationService.handleInboundMessage(inbound);
      if (applicantOptOuts > 0 && !outcome.handled) {
        return res.json({ status: "inbound_processed", outcome: { handled: true, action: "APPLICANT_OPT_OUT_RECORDED" } });
      }
      return res.json({ status: "inbound_processed", outcome });
    }

    return res.json({ status: "acknowledged" });
  } catch (err: any) {
    console.error("[POST /webhooks/messaging Error]:", err);
    return res.status(500).json({ error: "Webhook processing error" });
  }
});

// PUT /applications/:id/referees/:refereeId (Applicant replaces referee)
router.put("/:id/referees/:refereeId", async (req: Request, res: Response) => {
  const { fullName, phone, relationship, email } = req.body;
  if (!fullName || !phone) {
    return res.status(400).json({ error: "Full name and phone number are required for the new referee." });
  }

  try {
    const result = await refereeVerificationService.replaceReferee(req.params.id, req.params.refereeId, {
      fullName,
      phone,
      relationship,
      email,
    });

    if (!result.success) {
      return res.status(result.status || 400).json({ error: result.error });
    }

    return res.json({ success: true, message: "Referee updated successfully and verification initiated.", referee: result.referee });
  } catch (err: any) {
    console.error("[PUT /:id/referees/:refereeId Error]:", err);
    return res.status(500).json({ error: "Failed to update referee" });
  }
});

// GET /applications/:id/referee-verification (Admin & Applicant view)
router.get("/:id/referee-verification", async (req: Request, res: Response) => {
  try {
    const details = await refereeVerificationService.getApplicationRefereeDetails(req.params.id);
    if (!details) {
      return res.status(404).json({ error: "Application not found" });
    }
    return res.json(details);
  } catch (err: any) {
    console.error("[GET /:id/referee-verification Error]:", err);
    return res.status(500).json({ error: "Failed to retrieve referee verification details" });
  }
});

// POST /applications/referee-jobs/run (Background worker trigger)
router.post("/referee-jobs/run", async (_req: Request, res: Response) => {
  try {
    const stats = await refereeVerificationService.processScheduledJobs();
    return res.json({ success: true, ...stats });
  } catch (err: any) {
    console.error("[POST /referee-jobs/run Error]:", err);
    return res.status(500).json({ error: "Failed to run scheduled jobs" });
  }
});

export default router;