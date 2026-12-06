import { Router, Request, Response } from "express";
import { eq, desc, or } from "drizzle-orm";
import { db } from "../index";
import { rejectBadEmail } from "../utils/emailCheck";
import {
  fundingOpportunities,
  fundingMaterials,
  fundingSubscribers,
  fundingAuditLogs,
} from "../db/schema";
import {
  FUNDING_EDITOR_ROLES,
  FUNDING_VERIFIER_ROLES,
  FUNDING_DELETE_ROLES,
  EDITABLE_OPPORTUNITY_FIELDS,
  checkDuplicateOpportunity,
  getDeadlineStatus,
  newFundingId,
  slugify,
  toNullableInt,
} from "../utils/fundingDesk";

const router = Router();

// The caller's identity comes only from the x-user-* headers the api-gateway
// sets after verifying the JWT signature (optionalAuthenticate on
// /api/funding-desk). The Bearer token is never decoded here: an unverified
// token can claim any role.
function extractUser(req: Request): { email: string; role: string } | null {
  const email = req.headers["x-user-email"];
  const role = req.headers["x-user-role"];
  if (typeof email !== "string" || !email.trim()) return null;
  return { email: email.trim(), role: typeof role === "string" && role.trim() ? role.trim() : "trainee" };
}

function hasRole(user: { role: string } | null, roles: string[]): user is { email: string; role: string } {
  return Boolean(user && roles.includes(user.role));
}

function isUniqueViolation(err: any): boolean {
  return err?.code === "23505";
}

const lc = (v: unknown) => (typeof v === "string" ? v.toLowerCase() : "");
const asArray = (v: unknown): string[] => (Array.isArray(v) ? v.filter((x) => typeof x === "string") : []);

// ─────────────────────────────────────────────
// 1. FUNDING OPPORTUNITIES ENDPOINTS
// ─────────────────────────────────────────────

/**
 * GET /funding-desk/opportunities
 * Public: published only, with the same filters and "open first" ordering the
 * website's old Next.js route used. ?admin=true with an editor role: all statuses.
 */
router.get("/opportunities", async (req: Request, res: Response) => {
  try {
    const user = extractUser(req);
    const adminView = req.query.admin === "true";
    // An expired token reaches us as an anonymous request (optionalAuthenticate).
    // Answer 401 so the admin page's authFetch refreshes the token, instead of
    // silently showing only published records.
    if (adminView && !hasRole(user, FUNDING_EDITOR_ROLES)) {
      return res.status(401).json({ error: "Unauthorized. Administrator or researcher credentials required." });
    }

    const page = Math.max(1, Number(req.query.page) || 1);
    const limit = Math.max(1, Math.min(100, Number(req.query.limit) || (adminView ? 20 : 9)));
    const offset = (page - 1) * limit;

    const statusFilter = typeof req.query.status === "string" ? req.query.status : "";
    const where = !adminView
      ? eq(fundingOpportunities.status, "published")
      : statusFilter && statusFilter !== "all"
        ? eq(fundingOpportunities.status, statusFilter)
        : undefined;

    let rows: any[] = await db
      .select()
      .from(fundingOpportunities)
      .where(where)
      .orderBy(desc(fundingOpportunities.updatedAt));

    const search = lc(req.query.search).trim();
    const category = typeof req.query.category === "string" ? req.query.category : "";

    if (search) {
      rows = rows.filter((o) =>
        adminView
          ? lc(o.title).includes(search) || lc(o.issuer?.name).includes(search) || lc(o.slug).includes(search)
          : lc(o.title).includes(search) ||
            lc(o.summary).includes(search) ||
            lc(o.issuer?.name).includes(search) ||
            lc(o.geography).includes(search) ||
            lc(o.category).includes(search) ||
            asArray(o.targetBeneficiaries).some((b) => lc(b).includes(search)),
      );
    }
    if (category && category !== "all") {
      rows = rows.filter((o) => o.category === category);
    }

    if (!adminView) {
      const geography = lc(req.query.geography).trim();
      const beneficiary = lc(req.query.beneficiary).trim();
      const deadlineStatus = typeof req.query.deadlineStatus === "string" ? req.query.deadlineStatus : "";

      if (geography && geography !== "all") {
        rows = rows.filter(
          (o) => lc(o.geography).includes(geography) || asArray(o.eligibleCountries).some((c) => lc(c).includes(geography)),
        );
      }
      if (beneficiary && beneficiary !== "all") {
        rows = rows.filter((o) => asArray(o.targetBeneficiaries).some((b) => lc(b).includes(beneficiary)));
      }
      if (deadlineStatus && deadlineStatus !== "all") {
        rows = rows.filter((o) => {
          const d = getDeadlineStatus(o);
          if (deadlineStatus === "open") return d === "open" || d === "closing_soon";
          if (deadlineStatus === "closing_soon") return d === "closing_soon";
          if (deadlineStatus === "rolling") return d === "rolling";
          if (deadlineStatus === "archived") return d === "closed";
          return true;
        });
      }

      // Open / closing soon first, then by closing date, then by title.
      rows.sort((a, b) => {
        const closedA = getDeadlineStatus(a) === "closed";
        const closedB = getDeadlineStatus(b) === "closed";
        if (closedA !== closedB) return closedA ? 1 : -1;
        if (a.closingDate && b.closingDate) {
          return new Date(a.closingDate).getTime() - new Date(b.closingDate).getTime();
        }
        return String(a.title).localeCompare(String(b.title));
      });
    }

    const total = rows.length;
    return res.json({
      items: rows.slice(offset, offset + limit),
      total,
      page,
      totalPages: Math.ceil(total / limit) || 1,
      limit,
    });
  } catch (err: any) {
    console.error("[fundingDesk] GET /opportunities error:", err);
    return res.status(500).json({ error: "Failed to retrieve opportunities" });
  }
});

/**
 * GET /funding-desk/opportunities/:slugOrId
 * Unpublished records are only visible to editors.
 */
router.get("/opportunities/:slugOrId", async (req: Request, res: Response) => {
  try {
    const { slugOrId } = req.params;
    const records = await db
      .select()
      .from(fundingOpportunities)
      .where(or(eq(fundingOpportunities.slug, slugOrId), eq(fundingOpportunities.id, slugOrId)));

    const item = records[0];
    if (!item || (item.status !== "published" && !hasRole(extractUser(req), FUNDING_EDITOR_ROLES))) {
      return res.status(404).json({ error: "Funding opportunity not found or not currently published." });
    }

    return res.json(item);
  } catch (err: any) {
    console.error("[fundingDesk] GET /opportunities/:id error:", err);
    return res.status(500).json({ error: "Failed to retrieve opportunity" });
  }
});

/**
 * POST /funding-desk/opportunities
 * Returns { opportunity, duplicateWarning? } — the admin "new" page shows the warning.
 */
router.post("/opportunities", async (req: Request, res: Response) => {
  try {
    const user = extractUser(req);
    if (!hasRole(user, FUNDING_EDITOR_ROLES)) {
      return res.status(401).json({ error: "Unauthorized. Administrator or researcher credentials required." });
    }

    const data = req.body || {};
    if (!data.title || !data.officialApplicationUrl || !data.category) {
      return res.status(400).json({ error: "Title, Official Application URL, and Category are mandatory fields." });
    }

    const existing = await db
      .select({
        id: fundingOpportunities.id,
        slug: fundingOpportunities.slug,
        title: fundingOpportunities.title,
        officialApplicationUrl: fundingOpportunities.officialApplicationUrl,
        issuer: fundingOpportunities.issuer,
      })
      .from(fundingOpportunities);

    const title = String(data.title).trim();
    const officialApplicationUrl = String(data.officialApplicationUrl).trim();
    const duplicate = checkDuplicateOpportunity(
      { officialApplicationUrl, title, issuerName: data.issuer?.name || "" },
      existing,
    );

    const id = newFundingId("opp");
    // slug is UNIQUE: a second opportunity with the same title gets a suffix
    // instead of a 500.
    let slug = slugify(title) || id;
    if (existing.some((o) => o.slug === slug)) slug = `${slug}-${id.slice(-8)}`;

    const newOpp = {
      id,
      slug,
      title,
      summary: data.summary || "",
      fullDescription: data.fullDescription || "",
      issuer: {
        id: data.issuer?.id || newFundingId("issuer"),
        name: data.issuer?.name || "Verified Institution",
        website: data.issuer?.website || "",
        country: data.issuer?.country || "Pan-African",
        issuerType: data.issuer?.issuerType || "Government",
        isVerified: Boolean(data.issuer?.isVerified),
      },
      category: data.category,
      geography: data.geography || "Sub-Saharan Africa",
      eligibleCountries: data.eligibleCountries || ["Nigeria"],
      targetBeneficiaries: data.targetBeneficiaries || ["Agribusinesses", "Livestock Producers"],
      currency: data.currency || "USD",
      fundingMin: toNullableInt(data.fundingMin),
      fundingMax: toNullableInt(data.fundingMax),
      fundingAmountDisclosed: data.fundingAmountDisclosed !== false,
      fundingAmountNotes: data.fundingAmountNotes || null,
      fundingType: data.fundingType || "Grant",
      eligibilityCriteria: data.eligibilityCriteria || [],
      applicationRequirements: data.applicationRequirements || [],
      practicalNextSteps: data.practicalNextSteps || [],
      openingDate: data.openingDate || null,
      closingDate: data.closingDate || null,
      hasUnknownDeadline: Boolean(data.hasUnknownDeadline),
      isRollingDeadline: Boolean(data.isRollingDeadline),
      officialApplicationUrl,
      sourceUrl: data.sourceUrl || officialApplicationUrl,
      status: data.status || "draft",
      verifiedBy: data.verifiedBy || null,
      verifiedAt: data.verifiedAt ? new Date(data.verifiedAt) : null,
      verificationNotes: data.verificationNotes || null,
      reVerificationDueDate: data.reVerificationDueDate || null,
      createdBy: user.email,
      updatedBy: user.email,
    };

    const [created] = await db.insert(fundingOpportunities).values(newOpp).returning();

    await db.insert(fundingAuditLogs).values({
      id: newFundingId("audit"),
      opportunityId: id,
      actorEmail: user.email,
      action: "CREATED",
      newStatus: newOpp.status,
      notes: `Created opportunity with initial status ${newOpp.status}`,
    });

    return res.status(201).json({
      opportunity: created,
      duplicateWarning: duplicate.isDuplicate ? duplicate : undefined,
    });
  } catch (err: any) {
    if (isUniqueViolation(err)) {
      return res.status(409).json({ error: "An opportunity with this slug already exists. Change the title and try again." });
    }
    console.error("[fundingDesk] POST /opportunities error:", err);
    return res.status(500).json({ error: "Failed to create funding opportunity." });
  }
});

/**
 * PATCH /funding-desk/opportunities/:id
 * Returns the updated opportunity object (not wrapped) — the admin edit page
 * reads `.status` straight off the response.
 */
router.patch("/opportunities/:id", async (req: Request, res: Response) => {
  try {
    const user = extractUser(req);
    if (!hasRole(user, FUNDING_EDITOR_ROLES)) {
      return res.status(401).json({ error: "Unauthorized. Valid administrator credentials required." });
    }

    const { id } = req.params;
    const [existing] = await db.select().from(fundingOpportunities).where(eq(fundingOpportunities.id, id));
    if (!existing) {
      return res.status(404).json({ error: "Opportunity not found." });
    }

    const data = req.body || {};
    const updatePayload: Record<string, any> = {};
    for (const field of EDITABLE_OPPORTUNITY_FIELDS) {
      if (data[field] !== undefined) updatePayload[field] = data[field];
    }
    if ("fundingMin" in updatePayload) updatePayload.fundingMin = toNullableInt(updatePayload.fundingMin);
    if ("fundingMax" in updatePayload) updatePayload.fundingMax = toNullableInt(updatePayload.fundingMax);
    if (typeof updatePayload.title === "string") updatePayload.title = updatePayload.title.trim();
    if (typeof updatePayload.slug === "string") {
      updatePayload.slug = slugify(updatePayload.slug) || existing.slug;
    }

    const [updated] = await db
      .update(fundingOpportunities)
      .set({ ...updatePayload, updatedBy: user.email, updatedAt: new Date() })
      .where(eq(fundingOpportunities.id, id))
      .returning();

    const newStatus = (updatePayload.status as string | undefined) || existing.status;
    await db.insert(fundingAuditLogs).values({
      id: newFundingId("audit"),
      opportunityId: id,
      actorEmail: user.email,
      action: newStatus !== existing.status ? "STATUS_CHANGED" : "EDITED",
      previousStatus: existing.status,
      newStatus,
      notes: `Updated record fields by ${user.email}`,
    });

    return res.json(updated);
  } catch (err: any) {
    if (isUniqueViolation(err)) {
      return res.status(409).json({ error: "Another opportunity already uses this slug." });
    }
    console.error("[fundingDesk] PATCH /opportunities/:id error:", err);
    return res.status(500).json({ error: "Failed to update funding opportunity." });
  }
});

/**
 * DELETE /funding-desk/opportunities/:id
 */
router.delete("/opportunities/:id", async (req: Request, res: Response) => {
  try {
    const user = extractUser(req);
    if (!hasRole(user, FUNDING_DELETE_ROLES)) {
      return res.status(403).json({ error: "Forbidden. Only senior administrators may remove opportunities." });
    }

    const { id } = req.params;
    const [existing] = await db.select().from(fundingOpportunities).where(eq(fundingOpportunities.id, id));
    if (!existing) {
      return res.status(404).json({ error: "Opportunity not found." });
    }

    await db.delete(fundingOpportunities).where(eq(fundingOpportunities.id, id));

    await db.insert(fundingAuditLogs).values({
      id: newFundingId("audit"),
      opportunityId: id,
      actorEmail: user.email,
      action: "ARCHIVED",
      previousStatus: existing.status,
      notes: `Deleted/Removed opportunity "${existing.title}"`,
    });

    return res.json({ success: true, message: "Opportunity removed." });
  } catch (err: any) {
    console.error("[fundingDesk] DELETE /opportunities/:id error:", err);
    return res.status(500).json({ error: "Failed to remove funding opportunity." });
  }
});

/**
 * POST /funding-desk/verify
 * Body: { opportunityId, verificationNotes, publishImmediately? }
 */
router.post("/verify", async (req: Request, res: Response) => {
  try {
    const user = extractUser(req);
    if (!hasRole(user, FUNDING_VERIFIER_ROLES)) {
      return res.status(403).json({ error: "Forbidden. Designated verifier or administrator authority required." });
    }

    const { opportunityId, verificationNotes, publishImmediately } = req.body || {};
    if (!opportunityId || typeof verificationNotes !== "string" || !verificationNotes.trim()) {
      return res.status(400).json({ error: "Opportunity ID and explicit verification notes are required." });
    }

    const [existing] = await db
      .select()
      .from(fundingOpportunities)
      .where(eq(fundingOpportunities.id, opportunityId));
    if (!existing) {
      return res.status(404).json({ error: "Opportunity not found." });
    }

    const targetStatus = publishImmediately ? "published" : "verified";
    const [updated] = await db
      .update(fundingOpportunities)
      .set({
        status: targetStatus,
        verifiedBy: user.email,
        verifiedAt: new Date(),
        verificationNotes: verificationNotes.trim(),
        updatedBy: user.email,
        updatedAt: new Date(),
      })
      .where(eq(fundingOpportunities.id, opportunityId))
      .returning();

    await db.insert(fundingAuditLogs).values({
      id: newFundingId("audit"),
      opportunityId,
      actorEmail: user.email,
      action: publishImmediately ? "PUBLISHED" : "VERIFIED",
      previousStatus: existing.status,
      newStatus: targetStatus,
      notes: verificationNotes.trim(),
    });

    return res.json({ success: true, opportunity: updated, status: targetStatus });
  } catch (err: any) {
    console.error("[fundingDesk] POST /verify error:", err);
    return res.status(500).json({ error: "Failed to process opportunity verification." });
  }
});

/**
 * GET /funding-desk/verify?opportunityId=...
 * Audit trail for the admin edit page (newest first, capped at 500 like the
 * old JSON file).
 */
router.get("/verify", async (req: Request, res: Response) => {
  try {
    if (!hasRole(extractUser(req), FUNDING_EDITOR_ROLES)) {
      return res.status(401).json({ error: "Unauthorized." });
    }

    const opportunityId = typeof req.query.opportunityId === "string" ? req.query.opportunityId : "";
    const logs = await db
      .select()
      .from(fundingAuditLogs)
      .where(opportunityId ? eq(fundingAuditLogs.opportunityId, opportunityId) : undefined)
      .orderBy(desc(fundingAuditLogs.timestamp))
      .limit(500);

    return res.json(logs);
  } catch (err: any) {
    console.error("[fundingDesk] GET /verify error:", err);
    return res.status(500).json({ error: "Failed to retrieve verification audit logs." });
  }
});

// ─────────────────────────────────────────────
// 2. FUNDING MATERIALS ENDPOINTS
// ─────────────────────────────────────────────

/**
 * GET /funding-desk/materials
 */
router.get("/materials", async (req: Request, res: Response) => {
  try {
    const isAdmin = req.query.admin === "true";
    const page = Math.max(1, Number(req.query.page) || 1);
    const limit = Math.max(1, Math.min(100, Number(req.query.limit) || (isAdmin ? 20 : 9)));
    const offset = (page - 1) * limit;

    const user = extractUser(req);
    const allowedRoles = ["admin", "sub_admin", "funding_researcher", "verifier"];
    const hasAdminAccess = Boolean(user && allowedRoles.includes(user.role));

    let rows: any[] = [];
    if (!isAdmin || !hasAdminAccess) {
      rows = await db
        .select()
        .from(fundingMaterials)
        .where(eq(fundingMaterials.status, "published"))
        .orderBy(desc(fundingMaterials.isFeatured), desc(fundingMaterials.updatedAt));
    } else {
      const statusFilter = req.query.status as string;
      if (statusFilter && statusFilter !== "all") {
        rows = await db
          .select()
          .from(fundingMaterials)
          .where(eq(fundingMaterials.status, statusFilter))
          .orderBy(desc(fundingMaterials.updatedAt));
      } else {
        rows = await db
          .select()
          .from(fundingMaterials)
          .orderBy(desc(fundingMaterials.updatedAt));
      }
    }

    const search = (req.query.search as string)?.toLowerCase().trim();
    const category = req.query.category as string;

    let filtered = rows;
    if (search) {
      filtered = filtered.filter(
        (m) =>
          m.title?.toLowerCase().includes(search) ||
          m.description?.toLowerCase().includes(search) ||
          (Array.isArray(m.tags) && m.tags.some((t: string) => t.toLowerCase().includes(search)))
      );
    }
    if (category && category !== "all") {
      filtered = filtered.filter((m) => m.category === category);
    }

    const total = filtered.length;
    const totalPages = Math.ceil(total / limit) || 1;
    const items = filtered.slice(offset, offset + limit);

    return res.json({
      items,
      total,
      page,
      totalPages,
      limit,
    });
  } catch (err: any) {
    console.error("[fundingDesk] GET /materials error:", err);
    return res.status(500).json({ error: "Failed to retrieve materials" });
  }
});

/**
 * GET /funding-desk/materials/:slugOrId
 */
router.get("/materials/:slugOrId", async (req: Request, res: Response) => {
  try {
    const { slugOrId } = req.params;
    const records = await db
      .select()
      .from(fundingMaterials)
      .where(or(eq(fundingMaterials.slug, slugOrId), eq(fundingMaterials.id, slugOrId)));

    if (!records.length) {
      return res.status(404).json({ error: "Material not found" });
    }

    const item = records[0];
    const user = extractUser(req);
    const allowedRoles = ["admin", "sub_admin", "funding_researcher", "verifier"];
    const hasAdminAccess = Boolean(user && allowedRoles.includes(user.role));

    if (item.status !== "published" && !hasAdminAccess) {
      return res.status(404).json({ error: "Material not found" });
    }

    // Increment download count
    await db
      .update(fundingMaterials)
      .set({ downloadCount: (item.downloadCount || 0) + 1 })
      .where(eq(fundingMaterials.id, item.id));

    return res.json(item);
  } catch (err: any) {
    console.error("[fundingDesk] GET /materials/:id error:", err);
    return res.status(500).json({ error: "Failed to retrieve material" });
  }
});

/**
 * POST /funding-desk/materials
 */
router.post("/materials", async (req: Request, res: Response) => {
  try {
    const user = extractUser(req);
    const allowedRoles = ["admin", "sub_admin", "funding_researcher", "verifier"];
    if (!user || !allowedRoles.includes(user.role)) {
      return res.status(401).json({ error: "Unauthorized" });
    }

    const data = req.body;
    if (!data.title || !data.downloadUrl || !data.category) {
      return res.status(400).json({ error: "Title, Download URL, and Category are required." });
    }

    const id = newFundingId("mat");
    const slug = (data.title || "")
      .toLowerCase()
      .trim()
      .replace(/[^\w\s-]/g, "")
      .replace(/[\s_-]+/g, "-")
      .replace(/^-+|-+$/g, "");

    const newMaterial = {
      id,
      slug: slug || id,
      title: data.title.trim(),
      description: data.description?.trim() || "",
      category: data.category,
      fileType: data.fileType || "PDF",
      fileSize: data.fileSize || "1.0 MB",
      downloadUrl: data.downloadUrl.trim(),
      targetAudience: data.targetAudience?.trim() || "Agribusiness Founders & Cooperatives",
      tags: Array.isArray(data.tags) ? data.tags : [],
      isFeatured: Boolean(data.isFeatured),
      status: data.status || "published",
      downloadCount: 0,
    };

    await db.insert(fundingMaterials).values(newMaterial);

    await db.insert(fundingAuditLogs).values({
      id: newFundingId("audit"),
      opportunityId: id,
      actorEmail: user.email,
      action: "CREATED",
      newStatus: newMaterial.status,
      notes: `Created funding material "${newMaterial.title}"`,
    });

    return res.status(201).json({ material: newMaterial });
  } catch (err: any) {
    console.error("[fundingDesk] POST /materials error:", err);
    return res.status(500).json({ error: "Failed to create material" });
  }
});

/**
 * DELETE /funding-desk/materials/:id
 */
router.delete("/materials/:id", async (req: Request, res: Response) => {
  try {
    const user = extractUser(req);
    const allowedRoles = ["admin", "sub_admin"];
    if (!user || !allowedRoles.includes(user.role)) {
      return res.status(401).json({ error: "Unauthorized" });
    }

    const { id } = req.params;
    const existing = await db
      .select()
      .from(fundingMaterials)
      .where(eq(fundingMaterials.id, id));

    if (!existing.length) {
      return res.status(404).json({ error: "Material not found" });
    }

    await db.delete(fundingMaterials).where(eq(fundingMaterials.id, id));

    await db.insert(fundingAuditLogs).values({
      id: newFundingId("audit"),
      opportunityId: id,
      actorEmail: user.email,
      action: "ARCHIVED",
      previousStatus: existing[0].status,
      notes: `Deleted funding material "${existing[0].title}"`,
    });

    return res.json({ success: true });
  } catch (err: any) {
    console.error("[fundingDesk] DELETE /materials/:id error:", err);
    return res.status(500).json({ error: "Failed to delete material" });
  }
});

// ─────────────────────────────────────────────
// 3. NEWSLETTER SUBSCRIPTION ENDPOINT
// ─────────────────────────────────────────────

/**
 * POST /funding-desk/newsletter
 * Body: { email, fullName?, consentGiven: true }
 * "The Advantage" funding briefing. Explicit consent is required.
 */
router.post("/newsletter", async (req: Request, res: Response) => {
  try {
    const { email, fullName, consentGiven } = req.body || {};

    if (consentGiven !== true) {
      return res.status(400).json({
        error: "Explicit consent is required to subscribe to The Advantage funding intelligence briefing.",
      });
    }
    if (typeof email !== "string" || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email.trim()) || email.length > 255) {
      return res.status(400).json({ error: "Please enter a valid email address." });
    }

    const normalized = email.toLowerCase().trim();
    if (await rejectBadEmail(res, normalized)) return;
    const alreadySubscribedResponse = {
      success: true,
      alreadySubscribed: true,
      message: "You are already subscribed to The Advantage funding briefings.",
    };

    const existing = await db
      .select({ id: fundingSubscribers.id })
      .from(fundingSubscribers)
      .where(eq(fundingSubscribers.email, normalized));
    if (existing.length > 0) {
      return res.json(alreadySubscribedResponse);
    }

    try {
      await db.insert(fundingSubscribers).values({
        id: newFundingId("sub"),
        email: normalized,
        fullName: typeof fullName === "string" && fullName.trim() ? fullName.trim().slice(0, 255) : null,
        source: "Oriyon Funding Desk — The Advantage",
      });
    } catch (err: any) {
      // Two submits racing on the same email: the UNIQUE index wins.
      if (isUniqueViolation(err)) return res.json(alreadySubscribedResponse);
      throw err;
    }

    return res.json({
      success: true,
      alreadySubscribed: false,
      message: "Thank you for subscribing to The Advantage by Fumi. You will receive curated funding alerts.",
    });
  } catch (err: any) {
    console.error("[fundingDesk] POST /newsletter error:", err);
    return res.status(500).json({ error: "Failed to process newsletter subscription." });
  }
});

export default router;
