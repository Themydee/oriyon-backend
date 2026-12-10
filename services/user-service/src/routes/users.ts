import { Router, Request, Response } from "express";
import { eq, and, isNull, sql, ilike, or, inArray, desc } from "drizzle-orm";
import { z } from "zod";
import crypto from "crypto";
import { db } from "../index";
import { users, cohorts, cohortMembers, groups, groupMembers, groupTrainers } from "../db/schema";
import { publishEvent } from "../rabbitmq";
import { getClientFrontendUrl } from "../utils/urlHelper";
import { prepareIdDocumentPayload, IdDocumentError } from "../utils/idDocumentPayload";
import { ensureReferralCode, referralRoleAllowed } from "../utils/referralCode";
import {
  resolveTargetCohort,
  findPreviousCohort,
  findPreviousCohortForUser,
  acceptsNewMembers,
  identityHeadersFrom,
} from "../utils/cohortRules";
import {
  DEFAULT_TRAINEE_CAPACITY,
  DEFAULT_PROXY_CAPACITY,
  TRACK_CAPS,
  TRACK_LABELS,
  trackFromRole,
  groupLetter,
  defaultPracticalDay,
  newSeatGroup,
  chooseSlot,
  noPlaceReason,
  occupy,
  release,
  allocate,
  type SeatGroup,
  type SlotType,
  type TrackKey,
} from "../services/groupAllocation";
import {
  PRACTICAL_SITES,
  siteById,
  normaliseSiteId,
  siteGroupName,
  siteGroupCodes,
  isConfiguredCode,
  type PracticalSite,
} from "../services/practicalSites";

// A group's location: a configured site id, or null for "no location".
const groupSiteIdField = z
  .string()
  .trim()
  .nullable()
  .optional()
  .transform((v) => (v ? normaliseSiteId(v) : v === undefined ? undefined : null))
  .refine((v) => v == null || !!siteById(v), {
    message: `siteId must be one of: ${PRACTICAL_SITES.map((s) => s.id).join(", ")}`,
  });

// Current seat usage of one group (regular places by track, proxy places).
async function loadSeatGroup(group: { id: string; traineeCapacity: number; proxyCapacity: number }): Promise<SeatGroup> {
  const seats = newSeatGroup(group.id, group.traineeCapacity ?? DEFAULT_TRAINEE_CAPACITY, group.proxyCapacity ?? DEFAULT_PROXY_CAPACITY);
  const rows = await db
    .select({ slotType: groupMembers.slotType, approvedRole: users.approvedRole })
    .from(groupMembers)
    .innerJoin(users, eq(users.id, groupMembers.userId))
    .where(eq(groupMembers.groupId, group.id));
  for (const r of rows) occupy(seats, trackFromRole(r.approvedRole), r.slotType === "proxy" ? "proxy" : "trainee");
  return seats;
}

// Badge fields for a person's cohort. No cohort names are checked: a "past
// cohort" is one that no longer takes new people (closed, inactive or ended).
//   isPastCohort / pastCohortName — use these
//   isCohort1 — deprecated alias of isPastCohort, kept so older screens work
//   cohortTag — "{cohort name} Member"
function pastCohortOf(
  userCohorts: { id: string; name: string }[],
  cohortRowById: Map<any, any>,
): { id: string; name: string } | null {
  const row = userCohorts.map((c) => cohortRowById.get(c.id)).find((c) => c && !acceptsNewMembers(c));
  return row ? { id: row.id, name: row.name } : null;
}

function pastCohortFields(past: { id: string; name: string } | null, cohortName: string | null) {
  return {
    isPastCohort: Boolean(past),
    pastCohortName: past ? past.name : null,
    isCohort1: Boolean(past),
    cohortTag: past ? `${past.name} Member` : cohortName ? `${cohortName} Member` : null,
  };
}

export const userRouter = Router();
export const cohortRouter = Router();

// ─────────────────────────────────────────────
// CALLER PERMISSIONS
// Identity comes from the x-user-* headers set by the api-gateway after it
// verifies the JWT (see middleware/internalAuth.ts for the gateway check).
// ─────────────────────────────────────────────

// Can manage any user (create, deactivate, change role/status)
const USER_ADMIN_ROLES = ["admin", "sub_admin"];
// Can list and view other users' profiles (admin dashboard pages)
const STAFF_ROLES = ["admin", "sub_admin", "trainer", "lead_trainer", "corper", "coordinator"];
// Can assign a physical training site to other users (cohorts page)
const SITE_ASSIGNER_ROLES = ["trainer", "lead_trainer", "corper"];
// Roles only a full admin may grant, and accounts only a full admin may edit
const PRIVILEGED_ROLES = ["admin", "sub_admin"];
// Roles only a full admin may grant, edit or deactivate. Applicant verifiers
// see applicants' personal data, so a sub_admin can't create or change them.
const ADMIN_MANAGED_ROLES = [...PRIVILEGED_ROLES, "applicant_verifier"];
const VERIFIER_ROLE = "applicant_verifier";
const hasText = (v: unknown) => typeof v === "string" && v.trim() !== "";
// Fields a user may change on their own profile
const SELF_EDITABLE_FIELDS = new Set([
  "firstName",
  "lastName",
  "phone",
  "address",
  "passportPicture",
  "passportUrl",
  "avatarUrl",
  "photo",
  "specialization",
  "idType",
  "idDocument",
  "idDocumentUrl",
  "idFilename",
  "idMimeType",
]);

function getCaller(req: Request) {
  const header = (name: string) => {
    const v = req.headers[name];
    return typeof v === "string" && v.trim() !== "" ? v.trim() : null;
  };
  const role = header("x-user-role")?.toLowerCase() ?? null;
  // Same rule as the gateway's requireRole: a trainee with an assigned
  // cooperative location also acts as a coordinator.
  const isTraineeCoordinator =
    role === "trainee" &&
    Boolean(header("x-user-assigned-state") || header("x-user-assigned-lga") || header("x-user-assigned-zone"));
  return {
    userId: header("x-user-id"),
    email: header("x-user-email")?.toLowerCase() ?? null,
    role,
    isUserAdmin: Boolean(role && USER_ADMIN_ROLES.includes(role)),
    isFullAdmin: role === "admin",
    isStaff: Boolean(role && STAFF_ROLES.includes(role)) || isTraineeCoordinator,
  };
}

// AUTHZ-01: a caller who is not staff may only see their own entry in a
// cohort or group member list (matched by id, or by email for accounts whose
// ids were split), and may not see trainers' contact details.
function ownMemberEntriesOnly<T extends { id: string | null; email?: string | null }>(
  caller: ReturnType<typeof getCaller>,
  members: T[]
): T[] {
  if (caller.isStaff) return members;
  return members.filter(
    (m) =>
      (caller.userId !== null && m.id === caller.userId) ||
      (caller.email !== null && typeof m.email === "string" && m.email.toLowerCase() === caller.email)
  );
}

function withoutContactDetails<T extends { email?: unknown; phone?: unknown }>(
  caller: ReturnType<typeof getCaller>,
  people: T[]
): object[] {
  if (caller.isStaff) return people;
  return people.map(({ email: _email, phone: _phone, ...rest }) => rest);
}

// Last-admin protection: the platform must always keep at least one active
// admin. Used by bulk-status, PATCH /users/:id and DELETE /users/:id.
async function countActiveAdmins(): Promise<number> {
  const [{ count }] = await db
    .select({ count: sql<number>`count(*)::int` })
    .from(users)
    .where(and(sql`lower(${users.role}) = 'admin'`, eq(users.isActive, true)));
  return Number(count);
}

const isActiveAdmin = (u: { role: string | null; isActive: boolean | null } | undefined) =>
  Boolean(u && u.isActive && String(u.role ?? "").toLowerCase() === "admin");

const LAST_ADMIN_ERROR = "This would leave no active admin account";

// ─────────────────────────────────────────────
// USERS
// ─────────────────────────────────────────────

const userListProjection = {
  id: users.id,
  email: users.email,
  firstName: users.firstName,
  lastName: users.lastName,
  phone: users.phone,
  address: users.address,
  role: users.role,
  gender: users.gender,
  age: users.age,
  dateOfBirth: users.dateOfBirth,
  assignedState: users.assignedState,
  assignedLga: users.assignedLga,
  assignedZone: users.assignedZone,
  physicalSiteId: users.physicalSiteId,
  isCooperativeOnly: users.isCooperativeOnly,
  isActive: users.isActive,
  blacklistReason: users.blacklistReason,
  approvedRole: users.approvedRole,
  specialization: users.specialization,
  idType: users.idType,
  idFilename: users.idFilename,
  idMimeType: users.idMimeType,
  idUploadedAt: users.idUploadedAt,
  kycStatus: users.kycStatus,
  kycRejectionReason: users.kycRejectionReason,
  passportUrl: users.passportUrl,
  avatarUrl: users.avatarUrl,
  referralCode: users.referralCode,
  createdAt: users.createdAt,
  updatedAt: users.updatedAt,
};

function normalizeUserRow(user: any) {
  if (!user) return null;
  const firstName = user.firstName || user.first_name || "";
  const lastName = user.lastName || user.last_name || "";
  const rawPhoto = user.passportPicture || user.passport_picture || user.passportUrl || user.passport_url || user.avatarUrl || user.avatar_url || user.photo || user.photo_url;
  const passportPicture = typeof rawPhoto === "string" && rawPhoto.trim() !== "" ? rawPhoto : null;
  const idType = user.idType || user.id_type || null;
  const idDocument = user.idDocument || user.id_document || null;
  const idFilename = user.idFilename || user.id_filename || null;
  const idMimeType = user.idMimeType || user.id_mime_type || null;
  const idUploadedAt = user.idUploadedAt || user.id_uploaded_at || null;
  const kycStatus = user.kycStatus || user.kyc_status || null;
  const kycRejectionReason = user.kycRejectionReason || user.kyc_rejection_reason || null;
  const rawActive = user.isActive ?? user.is_active;
  const isActive = rawActive === true || rawActive === "true" || rawActive === 1;

  // Clean out redundant large base64 string duplicates from user object
  const {
    passport_picture: _p1,
    passport_url: _p2,
    avatar_url: _p3,
    photo: _p4,
    avatarUrl: _p5,
    id_document: _id1,
    ...cleanUser
  } = user;

  return {
    ...cleanUser,
    id: user.id,
    email: user.email,
    firstName,
    lastName,
    first_name: firstName,
    last_name: lastName,
    phone: user.phone || null,
    address: user.address || null,
    role: user.role || "trainee",
    assignedState: user.assignedState || user.assigned_state || null,
    assignedLga: user.assignedLga || user.assigned_lga || null,
    assignedZone: user.assignedZone || user.assigned_zone || null,
    physicalSiteId: user.physicalSiteId || user.physical_site_id || null,
    isCooperativeOnly: user.isCooperativeOnly || user.is_cooperative_only || false,
    isActive,
    is_active: isActive,
    blacklistReason: user.blacklistReason || user.blacklist_reason || null,
    approvedRole: user.approvedRole || user.approved_role || null,
    specialization: user.specialization || null,
    referralCode: user.referralCode || user.referral_code || null,
    idType,
    id_type: idType,
    // The ID file itself is never sent with a profile; admins download it from
    // GET /users/:id/id-document (admin-only, see id-document.ts).
    idDocument: null,
    idDocumentUrl: null,
    // List queries don't load the file, so fall back to its upload details.
    hasIdDocument: Boolean(idDocument) || Boolean(idUploadedAt && idFilename),
    idFilename,
    id_filename: idFilename,
    idMimeType,
    id_mime_type: idMimeType,
    idUploadedAt,
    id_uploaded_at: idUploadedAt,
    kycStatus,
    kyc_status: kycStatus,
    kycRejectionReason,
    kyc_rejection_reason: kycRejectionReason,
    passportPicture,
    passportUrl: passportPicture,
  };
}

// ?site= filter for the admin Users page: "unassigned", or a comma-separated
// list of values a site may be stored under (its id, name and code — see the
// frontend's lib/sitesData.ts), matched case-insensitively.
function parseSiteFilter(raw: unknown): { unassigned: true } | { values: string[] } | null {
  if (typeof raw !== "string" || !raw.trim() || raw === "all") return null;
  if (raw === "unassigned") return { unassigned: true };
  const values = raw
    .split(",")
    .map((v) => v.trim().toLowerCase())
    .filter((v) => v && v.length <= 100)
    .slice(0, 10);
  return values.length ? { values } : null;
}

// GET /users
// Supports: ?page=1&limit=50&search=john&role=trainee&site=napri-shika
userRouter.get("/", async (req: Request, res: Response) => {
  if (!getCaller(req).isStaff) {
    return res.status(403).json({ error: "Forbidden — insufficient role" });
  }
  try {
    const page = Math.max(1, parseInt(req.query.page as string) || 1);
    const limit = Math.min(1000, Math.max(1, parseInt(req.query.limit as string) || 20));
    const offset = (page - 1) * limit;
    const search = (req.query.search as string) || "";
    const roleFilter = req.query.role as string | undefined;
    const siteFilter = parseSiteFilter(req.query.site);
    // ?emails=a@x.com,b@y.com : only these users (at most 50), e.g. the
    // applicants on one page of the admin applications list.
    const emailFilter =
      typeof req.query.emails === "string"
        ? Array.from(
            new Set(
              req.query.emails
                .split(",")
                .map((e) => e.trim().toLowerCase())
                .filter((e) => e && e.length <= 255)
            )
          ).slice(0, 50)
        : null;

    // Build where conditions
    const conditions = [];
    if (emailFilter) {
      if (emailFilter.length === 0) return res.status(400).json({ error: "emails must list at least one email address." });
      conditions.push(inArray(sql`LOWER(TRIM(${users.email}))`, emailFilter));
    }
    if (search) {
      const rawSearch = search.trim().toLowerCase();
      const terms = rawSearch.split(/\s+/).filter(Boolean);
      if (terms.length > 0) {
        const termConds = terms.map((t) =>
          or(
            ilike(users.firstName, `%${t}%`),
            ilike(users.lastName, `%${t}%`),
            ilike(users.email, `%${t}%`),
            ilike(users.phone, `%${t}%`),
            ilike(users.specialization, `%${t}%`)
          )
        );
        const fullQ = `%${rawSearch}%`;
        const combinedCond = or(
          sql`LOWER(CONCAT(${users.firstName}, ' ', ${users.lastName})) LIKE ${fullQ}`,
          sql`LOWER(CONCAT(${users.lastName}, ' ', ${users.firstName})) LIKE ${fullQ}`
        );
        conditions.push(or(and(...termConds), combinedCond));
      }
    }

    if (roleFilter && roleFilter !== "all") {
      if (roleFilter === "cooperative") {
        conditions.push(and(eq(users.role, "trainee" as any), eq(users.isCooperativeOnly, true)));
      } else if (roleFilter === "trainee") {
        conditions.push(and(eq(users.role, "trainee" as any), or(eq(users.isCooperativeOnly, false), sql`${users.isCooperativeOnly} IS NULL`)));
      } else {
        conditions.push(eq(users.role, roleFilter as any));
      }
    }

    if (siteFilter) {
      conditions.push(
        "unassigned" in siteFilter
          ? sql`(${users.physicalSiteId} IS NULL OR TRIM(${users.physicalSiteId}) = '')`
          : inArray(sql`LOWER(TRIM(${users.physicalSiteId}))`, siteFilter.values)
      );
    }

    const whereClause = conditions.length > 0 ? and(...conditions) : undefined;

    // Calculate role breakdown counts
    const roleCounts: Record<string, number> = {
      all: 0,
      trainee: 0,
      cooperative: 0,
      trainer: 0,
      lead_trainer: 0,
      corper: 0,
      sub_admin: 0,
      admin: 0,
    };

    try {
      const countsRes: any[] = await db
        .select({
          role: users.role,
          isCoop: users.isCooperativeOnly,
          cnt: sql<number>`count(*)::int`,
        })
        .from(users)
        .groupBy(users.role, users.isCooperativeOnly);

      let grandTotal = 0;
      countsRes.forEach((r) => {
        const c = Number(r.cnt || 0);
        grandTotal += c;
        if (r.role === "trainee") {
          if (r.isCoop) roleCounts.cooperative += c;
          else roleCounts.trainee += c;
        } else if (r.role) {
          roleCounts[r.role] = (roleCounts[r.role] || 0) + c;
        }
      });
      roleCounts.all = grandTotal;
    } catch {
      // Non-fatal if role counts query fails
    }

    let allUsers: any[] = [];
    let count = 0;

    // Paginated users with raw SQL fallback for missing columns on live DB
    try {
      const [usersRows, countRes] = await Promise.all([
        db
          .select(userListProjection)
          .from(users)
          .where(whereClause)
          .orderBy(desc(users.createdAt))
          .limit(limit)
          .offset(offset),
        db
          .select({ count: sql<number>`count(*)::int` })
          .from(users)
          .where(whereClause),
      ]);
      allUsers = usersRows || [];
      count = Number(countRes?.[0]?.count || 0);
    } catch (drizzleErr) {
      console.error("Drizzle select /users failed, using raw SQL fallback:", drizzleErr);
      try {
        const conditions: any[] = [];

        if (search) {
          const searchPattern = `%${search}%`;
          conditions.push(sql`(first_name ILIKE ${searchPattern} OR last_name ILIKE ${searchPattern} OR email ILIKE ${searchPattern})`);
        }
        if (roleFilter && roleFilter !== "all") {
          conditions.push(sql`role = ${roleFilter}`);
        }
        if (siteFilter) {
          conditions.push(
            "unassigned" in siteFilter
              ? sql`(physical_site_id IS NULL OR TRIM(physical_site_id) = '')`
              : sql`LOWER(TRIM(physical_site_id)) IN (${sql.join(siteFilter.values.map((v) => sql`${v}`), sql`, `)})`
          );
        }

        const whereSql = conditions.length > 0 ? sql`WHERE ${sql.join(conditions, sql` AND `)}` : sql``;
        const safeLimit = Math.max(1, Math.min(1000, Number(limit) || 10));
        const safeOffset = Math.max(0, Number(offset) || 0);

        const usersQuery = sql`
          SELECT 
            id, email, first_name, last_name, phone, address, role, gender, age, 
            date_of_birth, assigned_state, assigned_lga, assigned_zone, physical_site_id, 
            is_cooperative_only, is_active, blacklist_reason, approved_role, specialization, 
            id_type, id_filename, id_mime_type, id_uploaded_at, kyc_status, 
            kyc_rejection_reason, passport_url, avatar_url, created_at, updated_at
          FROM users ${whereSql} 
          ORDER BY created_at DESC 
          LIMIT ${safeLimit} OFFSET ${safeOffset}
        `;
        const countQuery = sql`SELECT count(*)::int AS count FROM users ${whereSql}`;

        const [rawUsersRes, rawCountRes] = await Promise.all([
          db.execute(usersQuery),
          db.execute(countQuery),
        ]);

        allUsers = (rawUsersRes as any)?.rows || (Array.isArray(rawUsersRes) ? rawUsersRes : []);
        const countRow = (rawCountRes as any)?.rows?.[0] || (Array.isArray(rawCountRes) ? rawCountRes[0] : null);
        count = Number(countRow?.count || 0);
      } catch (rawErr) {
        console.error("Raw SQL /users fallback failed:", rawErr);
      }
    }

    if (!allUsers || allUsers.length === 0) {
      return res.json({
        data: [],
        users: [],
        total: count,
        roleCounts,
        pagination: { page, limit, total: count, totalPages: Math.ceil(count / limit) || 1 },
      });
    }

    // Only fetch memberships for the current page of users
    const userIds = allUsers.map((u) => u.id).filter(Boolean);

    let allCohortMembers: any[] = [];
    let allGroupMembers: any[] = [];
    let allCohorts: any[] = [];
    let allGroups: any[] = [];

    if (userIds.length > 0) {
      const [cmRes, gmRes, cRes, gRes] = await Promise.all([
        db.select().from(cohortMembers).where(inArray(cohortMembers.userId, userIds)).catch((e) => { console.error("Error fetching cohortMembers:", e); return []; }),
        db.select().from(groupMembers).where(inArray(groupMembers.userId, userIds)).catch((e) => { console.error("Error fetching groupMembers:", e); return []; }),
        db.select().from(cohorts).catch((e) => { console.error("Error fetching cohorts:", e); return []; }),
        db.select().from(groups).catch((e) => { console.error("Error fetching groups:", e); return []; }),
      ]);
      allCohortMembers = cmRes || [];
      allGroupMembers = gmRes || [];
      allCohorts = cRes || [];
      allGroups = gRes || [];
    }

    const cohortMap = new Map((allCohorts || []).map((c: any) => [c.id, c.name]));
    const cohortRowById = new Map((allCohorts || []).map((c: any) => [c.id, c]));
    const groupMap = new Map((allGroups || []).map((g: any) => [g.id, g.name]));

    const userCohortMap = new Map<string, { id: string; name: string }[]>();
    for (const cm of allCohortMembers) {
      const cohortName = cohortMap.get(cm.cohortId) || "";
      if (!userCohortMap.has(cm.userId)) userCohortMap.set(cm.userId, []);
      userCohortMap.get(cm.userId)!.push({ id: cm.cohortId, name: cohortName });
    }

    const userGroupMap = new Map<string, { id: string; name: string }[]>();
    for (const gm of allGroupMembers) {
      const groupName = groupMap.get(gm.groupId) || "";
      if (!userGroupMap.has(gm.userId)) userGroupMap.set(gm.userId, []);
      userGroupMap.get(gm.userId)!.push({ id: gm.groupId, name: groupName });
    }

    const usersWithMemberships = allUsers.map((u) => {
      const normalized = normalizeUserRow(u);
      const userCohorts = userCohortMap.get(u.id) || [];
      const primaryCohort = userCohorts[0];
      const past = pastCohortOf(userCohorts, cohortRowById);
      const cohortName = primaryCohort ? primaryCohort.name : null;
      return {
        ...normalized,
        cohortId: primaryCohort ? primaryCohort.id : null,
        cohortName,
        ...pastCohortFields(past, cohortName),
        cohorts: userCohorts,
        groups: userGroupMap.get(u.id) || [],
      };
    });

    return res.json({
      data: usersWithMemberships,
      users: usersWithMemberships,
      total: count,
      roleCounts,
      pagination: {
        page,
        limit,
        total: count,
        totalPages: Math.ceil(count / limit) || 1,
      },
    });
  } catch (err) {
    console.error("GET /users error:", err);
    return res.status(500).json({ error: "Failed to fetch users" });
  }
});

// GET /users/:id
userRouter.get("/:id", async (req: Request, res: Response) => {
  try {
    const id = req.params.id;
    const isUuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id);
    if (!isUuid) {
      return res.status(400).json({ error: "Invalid user ID format" });
    }

    // Users may read their own profile; staff may read anyone's
    const caller = getCaller(req);
    if (caller.userId !== id && !caller.isStaff) {
      return res.status(403).json({ error: "Forbidden — you can only view your own profile" });
    }

    const headerUserId = req.headers["x-user-id"] as string | undefined;
    const headerEmail = req.headers["x-user-email"] as string | undefined;
    const headerRole = (req.headers["x-user-role"] as any) || "trainee";

    let user: any = null;

    // 1. Try fetching user by ID using Drizzle
    try {
      const rows = await db
        .select(userListProjection)
        .from(users)
        .where(eq(users.id, id))
        .limit(1);
      user = rows[0] || null;
    } catch (drizzleErr) {
      console.error(`Drizzle select by ID failed, falling back to raw SQL:`, drizzleErr);
      try {
        const rawRes = await db.execute(sql`
          SELECT 
            id, email, first_name, last_name, phone, address, role, gender, age, 
            date_of_birth, assigned_state, assigned_lga, assigned_zone, physical_site_id, 
            is_cooperative_only, is_active, blacklist_reason, approved_role, specialization, 
            id_type, id_filename, id_mime_type, id_uploaded_at, kyc_status, 
            kyc_rejection_reason, passport_url, avatar_url, created_at, updated_at
          FROM users WHERE id = ${id}::uuid LIMIT 1
        `);
        const rows = (rawRes as any)?.rows || (Array.isArray(rawRes) ? rawRes : []);
        user = rows[0] || null;
      } catch (rawErr) {
        console.error(`Raw SQL fetch by ID failed:`, rawErr);
      }
    }

    const isSelfRequest = Boolean(headerUserId && headerUserId === id);
    const normalizedHeaderEmail = headerEmail ? headerEmail.trim().toLowerCase() : null;

    // 2. If not found by ID and requesting own profile, try case-insensitive lookup by email
    if (!user && isSelfRequest && normalizedHeaderEmail) {
      try {
        const rows = await db
          .select(userListProjection)
          .from(users)
          .where(sql`LOWER(TRIM(${users.email})) = ${normalizedHeaderEmail}`)
          .limit(1);
        user = rows[0] || null;
      } catch (emailErr) {
        console.error(`Drizzle select by email failed, falling back to raw SQL:`, emailErr);
        try {
          const rawRes = await db.execute(sql`
            SELECT 
              id, email, first_name, last_name, phone, address, role, gender, age, 
              date_of_birth, assigned_state, assigned_lga, assigned_zone, physical_site_id, 
              is_cooperative_only, is_active, blacklist_reason, approved_role, specialization, 
              id_type, id_filename, id_mime_type, id_uploaded_at, kyc_status, 
              kyc_rejection_reason, passport_url, avatar_url, created_at, updated_at
            FROM users WHERE LOWER(TRIM(email)) = ${normalizedHeaderEmail} LIMIT 1
          `);
          const rows = (rawRes as any)?.rows || (Array.isArray(rawRes) ? rawRes : []);
          user = rows[0] || null;
        } catch (rawErr) {
          console.error(`Raw SQL fetch by email failed:`, rawErr);
        }
      }
    }

    // 3. If still missing and request is for authenticated user's own profile, auto-provision
    if (!user && isSelfRequest && normalizedHeaderEmail) {
      try {
        const validRoles = ["trainee", "trainer", "coordinator", "lead_trainer", "admin", "sub_admin", "cooperative", "corper"];
        const [newUser] = await db
          .insert(users)
          .values({
            id,
            email: normalizedHeaderEmail,
            firstName: "Trainee",
            lastName: "User",
            role: validRoles.includes(headerRole) ? headerRole : "trainee",
            isActive: true,
          })
          .onConflictDoNothing()
          .returning();

        if (newUser) {
          user = newUser;
        } else {
          try {
            const rawRes = await db.execute(sql`
              SELECT * FROM users
              WHERE id = ${id}::uuid OR LOWER(TRIM(email)) = ${normalizedHeaderEmail}
              LIMIT 1
            `);
            const rows = (rawRes as any)?.rows || (Array.isArray(rawRes) ? rawRes : []);
            user = rows[0] || null;
          } catch { /* ignore */ }
        }
      } catch (provisionErr) {
        console.error(`Auto-provisioning user profile for ${id} failed:`, provisionErr);
      }
    }

    if (!user) {
      return res.status(404).json({ error: "User not found" });
    }

    const resolvedUserId = user.id || id;
    const [membershipRes, groupMembershipRes, allCohorts] = await Promise.all([
      db
        .select()
        .from(cohortMembers)
        .where(
          resolvedUserId !== id
            ? or(eq(cohortMembers.userId, resolvedUserId), eq(cohortMembers.userId, id))
            : eq(cohortMembers.userId, resolvedUserId)
        )
        .catch((e) => {
          console.error("Error fetching cohort membership for user:", e);
          return [];
        }),
      db
        .select()
        .from(groupMembers)
        .where(
          resolvedUserId !== id
            ? or(eq(groupMembers.userId, resolvedUserId), eq(groupMembers.userId, id))
            : eq(groupMembers.userId, resolvedUserId)
        )
        .catch((e) => {
          console.error("Error fetching group membership for user:", e);
          return [];
        }),
      db.select().from(cohorts).catch(() => []),
    ]);

    const cohortMap = new Map((allCohorts || []).map((c: any) => [c.id, c.name]));
    const userCohorts = (membershipRes || []).map((m: any) => ({
      id: m.cohortId,
      name: cohortMap.get(m.cohortId) || "",
    }));
    const primaryCohort = userCohorts[0];
    const past = pastCohortOf(userCohorts, new Map((allCohorts || []).map((c: any) => [c.id, c])));
    const cohortName = primaryCohort ? primaryCohort.name : null;

    const normalized = normalizeUserRow(user);
    return res.json({
      ...normalized,
      cohortId: primaryCohort ? primaryCohort.id : null,
      cohortName,
      ...pastCohortFields(past, cohortName),
      cohorts: userCohorts,
      cohortMembers: membershipRes,
      groupMembers: groupMembershipRes,
    });
  } catch (err) {
    console.error(`GET /users/${req.params.id} error:`, err);
    return res.status(500).json({ error: "Failed to fetch user" });
  }
});

const createUserSchema = z.object({
  id: z.string().uuid().optional(),
  email: z.string().email("Invalid email address"),
  firstName: z.string().min(1, "First name is required"),
  lastName: z.string().min(1, "Last name is required"),
  phone: z.string().optional().nullable(),
  address: z.string().optional().nullable(),
  role: z.string().optional().default("trainee"),
  assignedState: z.string().optional().nullable(),
  assignedLga: z.string().optional().nullable(),
  assignedZone: z.string().optional().nullable(),
  physicalSiteId: z.string().optional().nullable(),
  isCooperativeOnly: z.boolean().optional().default(false),
  specialization: z.string().optional().nullable(),
  passportPicture: z.string().optional().nullable(),
  passportUrl: z.string().optional().nullable(),
  avatarUrl: z.string().optional().nullable(),
  photo: z.string().optional().nullable(),
});

// POST /users
userRouter.post("/", async (req: Request, res: Response) => {
  const caller = getCaller(req);
  if (!caller.isUserAdmin) {
    return res.status(403).json({ error: "Forbidden — insufficient role" });
  }

  const parsed = createUserSchema.safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ error: parsed.error.flatten() });

  if (ADMIN_MANAGED_ROLES.includes((parsed.data.role || "").toLowerCase()) && !caller.isFullAdmin) {
    return res.status(403).json({ error: "Only an admin can create admin, sub-admin or applicant-verifier accounts" });
  }
  // A verifier's access is limited to one state: an account without one is refused.
  if ((parsed.data.role || "").toLowerCase() === VERIFIER_ROLE && !hasText(parsed.data.assignedState)) {
    return res.status(400).json({ error: "An applicant verifier must be assigned a state." });
  }

  try {
    const cleanEmail = parsed.data.email.toLowerCase().trim();
    const [existing] = await db
      .select()
      .from(users)
      .where(eq(users.email, cleanEmail))
      .limit(1);
    if (existing) return res.status(409).json({ error: "User already exists with this email address" });

    const userId = parsed.data.id || crypto.randomUUID();
    const insertData = {
      id: userId,
      email: cleanEmail,
      firstName: parsed.data.firstName.trim(),
      lastName: parsed.data.lastName.trim(),
      phone: parsed.data.phone || null,
      address: parsed.data.address || null,
      role: (parsed.data.role as any) || "trainee",
      assignedState: parsed.data.assignedState || null,
      assignedLga: parsed.data.assignedLga || null,
      assignedZone: parsed.data.assignedZone || null,
      physicalSiteId: parsed.data.physicalSiteId || null,
      isCooperativeOnly: parsed.data.isCooperativeOnly || false,
      specialization: parsed.data.specialization || null,
      passportPicture: parsed.data.passportPicture || parsed.data.passportUrl || parsed.data.avatarUrl || parsed.data.photo || null,
      isActive: false,
    };

    const [newUser] = await db.insert(users).values(insertData).returning();

    // Personal referral link for the roles in REFERRAL_ROLES. A failure here
    // never blocks the account: an admin can create the code later.
    if (referralRoleAllowed(newUser.role)) {
      try {
        newUser.referralCode = await ensureReferralCode(newUser.id);
      } catch (codeErr) {
        console.error("[user-service] Referral code for new user failed:", codeErr);
      }
    }

    const baseUrl = getClientFrontendUrl(req);
    await publishEvent("user.created", {
      userId: newUser.id,
      email: newUser.email,
      firstName: newUser.firstName,
      lastName: newUser.lastName,
      role: newUser.role,
      assignedState: newUser.assignedState,
      assignedLga: newUser.assignedLga,
      assignedZone: newUser.assignedZone,
      baseUrl,
    }).catch((e) => console.warn("[user-service] Failed to publish user.created event:", e));

    return res.status(201).json(newUser);
  } catch (err: any) {
    console.error("[user-service] POST /users error:", err);
    return res.status(500).json({ error: "Failed to create user" });
  }
});

// POST /users/trainers/email
userRouter.post("/trainers/email", async (req: Request, res: Response) => {
  const schema = z.object({
    subject: z.string().min(1, "Subject is required"),
    body: z.string().min(1, "Body is required"),
    targetUserIds: z.array(z.string().uuid()).optional(),
  });

  const parsed = schema.safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ error: parsed.error.flatten() });

  try {
    let recipients: { id: string; email: string; firstName: string; lastName: string }[] = [];

    if (parsed.data.targetUserIds && parsed.data.targetUserIds.length > 0) {
      recipients = await db
        .select({
          id: users.id,
          email: users.email,
          firstName: users.firstName,
          lastName: users.lastName,
        })
        .from(users)
        .where(
          and(
            inArray(users.id, parsed.data.targetUserIds),
            or(eq(users.role, "trainer"), eq(users.role, "lead_trainer"))
          )
        );
    } else {
      recipients = await db
        .select({
          id: users.id,
          email: users.email,
          firstName: users.firstName,
          lastName: users.lastName,
        })
        .from(users)
        .where(
          and(
            or(eq(users.role, "trainer"), eq(users.role, "lead_trainer")),
            eq(users.isActive, true)
          )
        );
    }

    if (recipients.length === 0) {
      return res.status(404).json({ error: "No active trainers found to receive the email." });
    }

    let dispatched = 0;
    for (const u of recipients) {
      if (!u.email) continue;
      const personalizedBody = parsed.data.body
        .replace(/\{\{firstName\}\}/g, u.firstName || "Trainer")
        .replace(/\{\{lastName\}\}/g, u.lastName || "")
        .replace(/\{\{email\}\}/g, u.email);

      await publishEvent("application.custom_email_requested", {
        email: u.email,
        firstName: u.firstName,
        lastName: u.lastName,
        subject: parsed.data.subject,
        body: personalizedBody,
      }).catch((e) => console.warn(`[trainers/email] Failed to publish for ${u.email}:`, e));
      dispatched++;
    }

    return res.json({
      message: `Successfully dispatched customized email to ${dispatched} trainer(s)`,
      count: dispatched,
      trainers: recipients.map((r) => ({ id: r.id, email: r.email, name: `${r.firstName} ${r.lastName}`.trim() })),
    });
  } catch (err: any) {
    console.error("[trainers/email] error:", err);
    return res.status(500).json({ error: "Failed to send email to trainers" });
  }
});

// POST /users/bulk-email
// GET /users/me/referral-code
// The signed-in person's own referral code (null if they have none). Found by
// the gateway's x-user-id, then by email, because a few accounts have
// different ids in auth-service and user-service. Read-only: codes are given
// on creation, on becoming a verifier, or by an admin.
userRouter.get("/me/referral-code", async (req: Request, res: Response) => {
  const caller = getCaller(req);
  if (!caller.userId && !caller.email) return res.status(401).json({ error: "Unauthorized" });
  try {
    let row: { referralCode: string | null } | undefined;
    if (caller.userId && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(caller.userId)) {
      [row] = await db
        .select({ referralCode: users.referralCode })
        .from(users)
        .where(eq(users.id, caller.userId))
        .limit(1);
    }
    if (!row && caller.email) {
      [row] = await db
        .select({ referralCode: users.referralCode })
        .from(users)
        .where(sql`LOWER(TRIM(${users.email})) = ${caller.email}`)
        .limit(1);
    }
    res.set("Cache-Control", "no-store");
    return res.json({ referralCode: row?.referralCode ?? null });
  } catch (err) {
    console.error("GET /users/me/referral-code error:", err);
    return res.status(500).json({ error: "Failed to load your referral link" });
  }
});

// GET /users/me/first-name
// The caller's own first name. Called service-to-service by
// applications-service when a verifier books a call, so colleagues see who
// holds the booking. Not exposed through the gateway.
userRouter.get("/me/first-name", async (req: Request, res: Response) => {
  const caller = getCaller(req);
  if (!caller.userId && !caller.email) return res.status(401).json({ error: "Unauthorized" });
  try {
    let row: { firstName: string | null } | undefined;
    if (caller.userId && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(caller.userId)) {
      [row] = await db.select({ firstName: users.firstName }).from(users).where(eq(users.id, caller.userId)).limit(1);
    }
    if (!row && caller.email) {
      [row] = await db
        .select({ firstName: users.firstName })
        .from(users)
        .where(sql`LOWER(TRIM(${users.email})) = ${caller.email}`)
        .limit(1);
    }
    res.set("Cache-Control", "no-store");
    return res.json({ firstName: row?.firstName?.trim() || null });
  } catch (err) {
    console.error("GET /users/me/first-name error:", err);
    return res.status(500).json({ error: "Failed to load your name" });
  }
});

// POST /users/:id/referral-code
// Admin only. Gives an existing user a personal referral code if they don't
// have one (only for the roles in REFERRAL_ROLES) and returns it. Never
// replaces an existing code, so calling it twice is safe.
userRouter.post("/:id/referral-code", async (req: Request, res: Response) => {
  const caller = getCaller(req);
  if (!caller.isFullAdmin) {
    return res.status(403).json({ error: "Only an admin can create referral links" });
  }
  const id = req.params.id;
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id)) {
    return res.status(400).json({ error: "Invalid user ID format" });
  }
  try {
    const [target] = await db
      .select({ id: users.id, role: users.role, referralCode: users.referralCode })
      .from(users)
      .where(eq(users.id, id))
      .limit(1);
    if (!target) return res.status(404).json({ error: "User not found" });
    if (target.referralCode) return res.json({ referralCode: target.referralCode, created: false });
    if (!referralRoleAllowed(target.role)) {
      return res.status(400).json({ error: "Referral links are only given to applicant verifiers." });
    }
    const referralCode = await ensureReferralCode(id);
    if (!referralCode) return res.status(500).json({ error: "Could not create a referral link. Try again." });
    console.warn(`[user-service][audit] referral code ${referralCode} created for ${id} by ${caller.userId ?? "unknown"}`);
    return res.status(201).json({ referralCode, created: true });
  } catch (err) {
    console.error(`POST /users/${id}/referral-code error:`, err);
    return res.status(500).json({ error: "Failed to create referral link" });
  }
});

// POST /users/referral-owners   Body: { codes: string[] } (at most 50)
// Admin / sub-admin: who owns each referral code, for the referral counts on
// the applications page. Codes with no owner (hand-made links) are left out.
userRouter.post("/referral-owners", async (req: Request, res: Response) => {
  if (!getCaller(req).isUserAdmin) {
    return res.status(403).json({ error: "Forbidden — insufficient role" });
  }
  const parsed = z
    .object({ codes: z.array(z.string().trim().min(1).max(64)).max(50) })
    .safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ error: parsed.error.flatten() });
  const codes = Array.from(new Set(parsed.data.codes.map((c) => c.toUpperCase())));
  if (codes.length === 0) return res.json({ data: [] });

  try {
    const rows = await db
      .select({
        code: users.referralCode,
        userId: users.id,
        firstName: users.firstName,
        lastName: users.lastName,
        role: users.role,
        assignedState: users.assignedState,
      })
      .from(users)
      .where(inArray(users.referralCode, codes));
    return res.json({ data: rows });
  } catch (err) {
    console.error("POST /users/referral-owners error:", err);
    return res.status(500).json({ error: "Failed to look up referral owners" });
  }
});

// POST /users/lookup-by-ids
// Admin / internal: return minimal profile info for the given user ids.
// Used by auth-service to check which pending logins belong to real profiles.
userRouter.post("/lookup-by-ids", async (req: Request, res: Response) => {
  // Staff only — the same people who may list users (used by auth-service and
  // the gateway's /api/admin/results; not exposed through the gateway directly)
  if (!getCaller(req).isStaff) {
    return res.status(403).json({ error: "Forbidden" });
  }
  const parsed = z.object({ ids: z.array(z.string().uuid()).max(1000) }).safeParse(req.body);
  if (!parsed.success) {
    return res.status(400).json({ error: parsed.error.flatten() });
  }
  if (parsed.data.ids.length === 0) return res.json({ data: [] });

  try {
    const rows = await db
      .select({
        id: users.id,
        email: users.email,
        firstName: users.firstName,
        lastName: users.lastName,
        role: users.role,
        approvedRole: users.approvedRole,
        isCooperativeOnly: users.isCooperativeOnly,
        isActive: users.isActive,
      })
      .from(users)
      .where(inArray(users.id, parsed.data.ids));
    return res.json({ data: rows });
  } catch (err) {
    console.error("POST /users/lookup-by-ids error:", err);
    return res.status(500).json({ error: "Failed to look up users" });
  }
});

// POST /users/cohort-eligibility
// Called by applications-service before approving an application (with the
// approving admin's identity headers). Answers: which cohort would this
// approval enrol into, and was this person already in another cohort?
// Not exposed through the gateway.
userRouter.post("/cohort-eligibility", async (req: Request, res: Response) => {
  if (!getCaller(req).isStaff) {
    return res.status(403).json({ error: "Forbidden" });
  }
  const parsed = z
    .object({ email: z.string().email(), cohortId: z.string().uuid().nullable().optional() })
    .safeParse(req.body);
  if (!parsed.success) {
    return res.status(400).json({ error: parsed.error.flatten() });
  }

  try {
    const targetCohort = await resolveTargetCohort(parsed.data.cohortId ?? null);
    const identityHeaders = identityHeadersFrom(req);
    // requireLms: if the LMS can't confirm the person's history, refuse
    // (applications-service then tells the admin to retry) rather than guess.
    const previousCohort = await findPreviousCohort(parsed.data.email, targetCohort?.id ?? null, {
      identityHeaders,
      requireLms: true,
    });
    return res.json({
      eligible: Boolean(targetCohort) && !previousCohort,
      targetCohort,
      previousCohort,
    });
  } catch (err) {
    console.error("POST /users/cohort-eligibility error:", err);
    return res.status(500).json({ error: "Failed to check cohort eligibility" });
  }
});

// POST /users/cohort-member-emails   { cohortIds: uuid[] }  -> { emails: string[] }
// Service-to-service: applications-service uses it to leave Cohort 1 members
// out of the verifiers' applicant lists. Not exposed through the gateway.
// Lower-cased emails only, for admins, sub-admins and applicant verifiers.
const COHORT_EMAIL_ROLES = ["admin", "sub_admin", "applicant_verifier"];
const cohortEmailsSchema = z.object({ cohortIds: z.array(z.string().uuid()).min(1).max(10) });

userRouter.post("/cohort-member-emails", async (req: Request, res: Response) => {
  const caller = getCaller(req);
  if (!caller.role || !COHORT_EMAIL_ROLES.includes(caller.role)) {
    return res.status(403).json({ error: "Forbidden" });
  }
  const parsed = cohortEmailsSchema.safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ error: "cohortIds must list 1 to 10 cohort ids." });
  try {
    const rows = await db
      .selectDistinct({ email: sql<string>`LOWER(TRIM(${users.email}))` })
      .from(cohortMembers)
      .innerJoin(users, eq(users.id, cohortMembers.userId))
      .where(inArray(cohortMembers.cohortId, parsed.data.cohortIds));
    res.set("Cache-Control", "no-store");
    return res.json({ emails: rows.map((r) => r.email).filter(Boolean) });
  } catch (err) {
    console.error("POST /users/cohort-member-emails error:", err);
    return res.status(500).json({ error: "Failed to load cohort members" });
  }
});

userRouter.post("/bulk-email", async (req: Request, res: Response) => {
  const schema = z.object({
    subject: z.string().min(1, "Subject is required"),
    body: z.string().min(1, "Body is required"),
    targetUserIds: z.array(z.string().uuid()).optional(),
    targetRole: z.enum(["trainee", "trainer", "lead_trainer", "trainers", "all"]).optional(),
  });

  const parsed = schema.safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ error: parsed.error.flatten() });

  try {
    let recipients: { id: string; email: string; firstName: string; lastName: string }[] = [];

    if (parsed.data.targetUserIds && parsed.data.targetUserIds.length > 0) {
      recipients = await db
        .select({
          id: users.id,
          email: users.email,
          firstName: users.firstName,
          lastName: users.lastName,
        })
        .from(users)
        .where(inArray(users.id, parsed.data.targetUserIds));
    } else if (parsed.data.targetRole === "trainers" || parsed.data.targetRole === "trainer" || parsed.data.targetRole === "lead_trainer") {
      recipients = await db
        .select({
          id: users.id,
          email: users.email,
          firstName: users.firstName,
          lastName: users.lastName,
        })
        .from(users)
        .where(
          and(
            or(eq(users.role, "trainer"), eq(users.role, "lead_trainer")),
            eq(users.isActive, true)
          )
        );
    } else if (parsed.data.targetRole === "all") {
      recipients = await db
        .select({
          id: users.id,
          email: users.email,
          firstName: users.firstName,
          lastName: users.lastName,
        })
        .from(users)
        .where(eq(users.isActive, true));
    } else {
      recipients = await db
        .select({
          id: users.id,
          email: users.email,
          firstName: users.firstName,
          lastName: users.lastName,
        })
        .from(users)
        .leftJoin(cohortMembers, eq(users.id, cohortMembers.userId))
        .where(
          and(
            eq(users.role, "trainee"),
            eq(users.isCooperativeOnly, false),
            isNull(cohortMembers.id)
          )
        );
    }

    for (const u of recipients) {
      if (!u.email) continue;
      const personalizedBody = parsed.data.body
        .replace(/\{\{firstName\}\}/g, u.firstName || "there")
        .replace(/\{\{lastName\}\}/g, u.lastName || "")
        .replace(/\{\{email\}\}/g, u.email);

      await publishEvent("application.custom_email_requested", {
        email: u.email,
        firstName: u.firstName,
        lastName: u.lastName,
        subject: parsed.data.subject,
        body: personalizedBody,
      });
    }

    return res.json({
      message: `Dispatched bulk email to ${recipients.length} recipients`,
      count: recipients.length,
    });
  } catch (err) {
    console.error("[bulk-email] error:", err);
    return res.status(500).json({ error: "Failed to send bulk email" });
  }
});


// POST /users/bulk-status
userRouter.post("/bulk-status", async (req: Request, res: Response) => {
  const schema = z.object({
    userIds: z.array(z.string().uuid()).min(1, "userIds array cannot be empty"),
    isActive: z.boolean(),
    blacklistReason: z.string().optional().nullable(),
  });

  const parsed = schema.safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ error: parsed.error.flatten() });

  const { userIds, isActive, blacklistReason } = parsed.data;

  // AUTHZ-02: same protections as DELETE /users/:id, enforced here as well as
  // at the gateway.
  const caller = getCaller(req);
  if (!caller.isUserAdmin) {
    return res.status(403).json({ error: "Forbidden — insufficient role" });
  }

  try {
    const targets = await db
      .select({ id: users.id, role: users.role, isActive: users.isActive })
      .from(users)
      .where(inArray(users.id, userIds));

    const isPrivileged = (role: string | null) => ADMIN_MANAGED_ROLES.includes(String(role ?? "").toLowerCase());
    if (!caller.isFullAdmin && targets.some((t) => isPrivileged(t.role))) {
      return res.status(403).json({ error: "Only an admin can activate or deactivate admin, sub-admin or applicant-verifier accounts" });
    }

    if (!isActive) {
      const activeAdminTargets = targets.filter(isActiveAdmin).length;
      if (activeAdminTargets > 0 && (await countActiveAdmins()) - activeAdminTargets < 1) {
        return res.status(409).json({ error: LAST_ADMIN_ERROR });
      }
    }

    console.warn(
      `[user-service][audit] bulk-status by ${caller.userId ?? "unknown"} (${caller.role}): ` +
        `isActive=${isActive} for ${targets.length} user(s)`
    );

    const updatedUsers = await db
      .update(users)
      .set({
        isActive,
        blacklistReason: isActive ? null : (blacklistReason ?? null),
        updatedAt: new Date(),
      })
      .where(inArray(users.id, userIds))
      .returning();

    for (const u of updatedUsers) {
      await publishEvent("user.updated", {
        userId: u.id,
        role: u.role,
        assignedState: u.assignedState,
        assignedLga: u.assignedLga,
        assignedZone: u.assignedZone,
        isActive: u.isActive,
        blacklistReason: u.blacklistReason,
      });
    }

    return res.json({
      message: `Successfully updated status for ${updatedUsers.length} user(s)`,
      updatedCount: updatedUsers.length,
      users: updatedUsers,
    });
  } catch (err) {
    console.error("[bulk-status] error:", err);
    return res.status(500).json({ error: "Failed to update status for users" });
  }
});

// PATCH /users/:id
userRouter.patch("/:id", async (req: Request, res: Response) => {
  const allowedFields = z.object({
    firstName: z.string().optional(),
    lastName: z.string().optional(),
    phone: z.string().optional().nullable(),
    address: z.string().optional().nullable(),
    passportPicture: z.string().optional().nullable(),
    passportUrl: z.string().optional().nullable(),
    avatarUrl: z.string().optional().nullable(),
    photo: z.string().optional().nullable(),
    isActive: z.boolean().optional(),
    blacklistReason: z.string().optional().nullable(),
    role: z.string().optional(),
    assignedState: z.string().optional().nullable(),
    assignedLga: z.string().optional().nullable(),
    assignedZone: z.string().optional().nullable(),
    approvedRole: z.string().optional().nullable(),
    physicalSiteId: z.string().optional().nullable(),
    specialization: z.string().optional().nullable(),
    idType: z.string().optional().nullable(),
    idDocument: z.string().optional().nullable(),
    idDocumentUrl: z.string().optional().nullable(),
    idFilename: z.string().optional().nullable(),
    idMimeType: z.string().optional().nullable(),
  });

  const parsed = allowedFields.safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ error: parsed.error.flatten() });

  try {
    const rawTargetId = req.params.id;
    const headerUserId = (req.headers["x-user-id"] as string | undefined)?.trim();
    const headerEmail = (req.headers["x-user-email"] as string | undefined)?.trim();
    const headerRole = ((req.headers["x-user-role"] as string | undefined) || "trainee").trim();

    const uuidRegex = /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/;
    const validTargetId = uuidRegex.test(rawTargetId)
      ? rawTargetId
      : (headerUserId && uuidRegex.test(headerUserId) ? headerUserId : null);
    const isSelfRequest = Boolean(
      headerUserId && (headerUserId === rawTargetId || headerUserId === validTargetId)
    );
    const normalizedHeaderEmail = headerEmail ? headerEmail.toLowerCase() : null;

    // ── Permission check ────────────────────────────────────────────────
    // admin / sub_admin: any field on any user (with the privileged-role limits below)
    // self:              profile and ID-document fields only
    // site assigners:    physicalSiteId on other users only
    const caller = getCaller(req);
    const requestedFields = Object.entries(parsed.data)
      .filter(([, value]) => value !== undefined)
      .map(([key]) => key);

    if (!caller.isUserAdmin) {
      let allowed: (field: string) => boolean;
      if (isSelfRequest) {
        allowed = (field) => SELF_EDITABLE_FIELDS.has(field);
      } else if (caller.role && SITE_ASSIGNER_ROLES.includes(caller.role)) {
        allowed = (field) => field === "physicalSiteId";
      } else {
        return res.status(403).json({ error: "Forbidden — you can only edit your own profile" });
      }
      const blocked = requestedFields.filter((field) => !allowed(field));
      if (blocked.length > 0) {
        return res.status(403).json({ error: `You are not allowed to change: ${blocked.join(", ")}` });
      }
    }

    const grantsPrivilegedRole = [parsed.data.role, parsed.data.approvedRole].some(
      (r) => typeof r === "string" && ADMIN_MANAGED_ROLES.includes(r.toLowerCase())
    );
    if (grantsPrivilegedRole && !caller.isFullAdmin) {
      return res.status(403).json({ error: "Only an admin can grant admin, sub-admin or applicant-verifier roles" });
    }

    // Resolve actual user-service row ID (handles auth-service vs user-service UUID drift for self requests)
    let resolvedTargetId: string | null = null;
    if (validTargetId) {
      try {
        const existingById = await db
          .select({ id: users.id })
          .from(users)
          .where(eq(users.id, validTargetId))
          .limit(1);
        if (existingById[0]?.id) {
          resolvedTargetId = existingById[0].id;
        }
      } catch {
        // Fall through to raw SQL lookup
        try {
          const rawById = await db.execute(sql`SELECT id FROM users WHERE id = ${validTargetId}::uuid LIMIT 1`);
          const rows = (rawById as any)?.rows || (Array.isArray(rawById) ? rawById : []);
          if (rows[0]?.id) resolvedTargetId = rows[0].id;
        } catch { /* ignore */ }
      }
    }

    if (!resolvedTargetId && isSelfRequest && normalizedHeaderEmail) {
      try {
        const rawByEmail = await db.execute(sql`
          SELECT id FROM users WHERE LOWER(TRIM(email)) = ${normalizedHeaderEmail} LIMIT 1
        `);
        const rows = (rawByEmail as any)?.rows || (Array.isArray(rawByEmail) ? rawByEmail : []);
        if (rows[0]?.id) {
          resolvedTargetId = rows[0].id;
        } else if (validTargetId) {
          const validRoles = ["trainee", "trainer", "coordinator", "lead_trainer", "admin", "sub_admin", "cooperative", "corper"];
          await db
            .insert(users)
            .values({
              id: validTargetId,
              email: normalizedHeaderEmail,
              firstName: parsed.data.firstName || "Trainee",
              lastName: parsed.data.lastName || "User",
              role: validRoles.includes(headerRole) ? headerRole : "trainee",
              isActive: true,
            })
            .onConflictDoNothing();
          const refetch = await db.execute(sql`
            SELECT id FROM users
            WHERE id = ${validTargetId}::uuid OR LOWER(TRIM(email)) = ${normalizedHeaderEmail}
            LIMIT 1
          `);
          const refetchedRows = (refetch as any)?.rows || (Array.isArray(refetch) ? refetch : []);
          if (refetchedRows[0]?.id) resolvedTargetId = refetchedRows[0].id;
        }
      } catch (resolveErr) {
        console.error(`Resolving user row for PATCH /users/${rawTargetId} failed:`, resolveErr);
      }
    }

    if (!resolvedTargetId) {
      return res.status(404).json({ error: "User not found" });
    }

    // Only a full admin may edit an admin / sub_admin account (other than their own profile)
    if (!caller.isFullAdmin && !isSelfRequest) {
      const [target] = await db
        .select({ role: users.role })
        .from(users)
        .where(eq(users.id, resolvedTargetId))
        .limit(1);
      if (target && ADMIN_MANAGED_ROLES.includes(String(target.role).toLowerCase())) {
        return res.status(403).json({ error: "Only an admin can edit admin, sub-admin or applicant-verifier accounts" });
      }
    }

    // A verifier must keep a state: refuse a change that would leave one without.
    if (parsed.data.role !== undefined || parsed.data.assignedState !== undefined) {
      const [current] = await db
        .select({ role: users.role, assignedState: users.assignedState })
        .from(users)
        .where(eq(users.id, resolvedTargetId))
        .limit(1);
      const finalRole = String(parsed.data.role ?? current?.role ?? "").toLowerCase();
      const finalState = parsed.data.assignedState !== undefined ? parsed.data.assignedState : current?.assignedState;
      if (finalRole === VERIFIER_ROLE && !hasText(finalState)) {
        return res.status(400).json({ error: "An applicant verifier must be assigned a state." });
      }
    }

    // Never deactivate or demote the last active admin (yourself included).
    const removesAdmin =
      parsed.data.isActive === false ||
      (typeof parsed.data.role === "string" && parsed.data.role.trim().toLowerCase() !== "admin");
    if (removesAdmin) {
      const [target] = await db
        .select({ role: users.role, isActive: users.isActive })
        .from(users)
        .where(eq(users.id, resolvedTargetId))
        .limit(1);
      if (isActiveAdmin(target) && (await countActiveAdmins()) <= 1) {
        return res.status(409).json({ error: LAST_ADMIN_ERROR });
      }
    }

    const updateData: any = { ...parsed.data, updatedAt: new Date() };
    delete updateData.idDocumentUrl;
    if (parsed.data.isActive === true) {
      updateData.blacklistReason = null;
    }

    // Populate all passport/photo fields if any photo string is provided
    const photoVal = parsed.data.passportPicture || parsed.data.passportUrl || parsed.data.avatarUrl || parsed.data.photo;
    if (photoVal) {
      updateData.passportPicture = photoVal;
      updateData.passportUrl = photoVal;
      updateData.avatarUrl = photoVal;
      updateData.photo = photoVal;
    }

    // Populate ID document fields if ID document string or type is provided
    // The file goes through the same checks as PATCH /:id/id-document; its type
    // and filename come from the checked file, never from the request.
    const docVal = parsed.data.idDocument || parsed.data.idDocumentUrl;
    delete updateData.idDocument;
    delete updateData.idFilename;
    delete updateData.idMimeType;
    if (docVal) {
      try {
        const prepared = await prepareIdDocumentPayload(docVal);
        updateData.idDocument = prepared.dataUri;
        updateData.idFilename = prepared.filename;
        updateData.idMimeType = prepared.mimeType;
      } catch (docErr: any) {
        if (docErr instanceof IdDocumentError) {
          return res.status(docErr.status).json({ error: docErr.message });
        }
        console.error("[users] PATCH id document check error:", docErr?.message || docErr);
        return res.status(400).json({ error: "The ID document could not be read. Please choose the file again." });
      }
    }
    if (docVal || parsed.data.idType) {
      if (parsed.data.idType) updateData.idType = parsed.data.idType;
      updateData.idUploadedAt = new Date();
      updateData.kycStatus = "pending";
    }

    let updated: any = null;

    // Try primary Drizzle update
    try {
      const [resRow] = await db
        .update(users)
        .set(updateData)
        .where(eq(users.id, resolvedTargetId))
        .returning();
      updated = resRow;
    } catch (updateErr) {
      console.error(`Primary Drizzle update for user ${resolvedTargetId} failed, trying per-column raw SQL fallback:`, updateErr);
    }

    // Per-column parameterized raw SQL fallback if primary update failed
    if (!updated) {
      const colMap: Record<string, string> = {
        firstName: "first_name",
        lastName: "last_name",
        phone: "phone",
        address: "address",
        specialization: "specialization",
        passportPicture: "passport_picture",
        passportUrl: "passport_url",
        avatarUrl: "avatar_url",
        photo: "photo",
        isActive: "is_active",
        blacklistReason: "blacklist_reason",
        role: "role",
        assignedState: "assigned_state",
        assignedLga: "assigned_lga",
        assignedZone: "assigned_zone",
        approvedRole: "approved_role",
        physicalSiteId: "physical_site_id",
        idType: "id_type",
        idDocument: "id_document",
        idFilename: "id_filename",
        idMimeType: "id_mime_type",
        idUploadedAt: "id_uploaded_at",
        kycStatus: "kyc_status",
        kycRejectionReason: "kyc_rejection_reason",
      };

      for (const [jsKey, sqlCol] of Object.entries(colMap)) {
        if (updateData[jsKey] !== undefined) {
          try {
            const val = updateData[jsKey];
            if (val === null) {
              await db.execute(sql`UPDATE users SET ${sql.raw(sqlCol)} = NULL WHERE id = ${resolvedTargetId}::uuid`);
            } else {
              await db.execute(sql`UPDATE users SET ${sql.raw(sqlCol)} = ${val} WHERE id = ${resolvedTargetId}::uuid`);
            }
          } catch (colErr) {
            console.warn(`Column ${sqlCol} update skipped (likely missing on DB):`, colErr);
          }
        }
      }

      try {
        await db.execute(sql`UPDATE users SET updated_at = NOW() WHERE id = ${resolvedTargetId}::uuid`);
        const rawRes = await db.execute(sql`SELECT * FROM users WHERE id = ${resolvedTargetId}::uuid LIMIT 1`);
        updated = (rawRes as any)?.rows?.[0] || (Array.isArray(rawRes) ? rawRes[0] : null);
      } catch (fetchErr) {
        console.error(`Fetching updated user row failed:`, fetchErr);
      }
    }

    if (!updated) return res.status(404).json({ error: "User not found" });

    const normalized = normalizeUserRow(updated);

    // Given one of the REFERRAL_ROLES (e.g. made a verifier): give them a code
    // if they don't have one. Existing codes are never changed.
    if (normalized && referralRoleAllowed(normalized.role) && !normalized.referralCode) {
      try {
        normalized.referralCode = await ensureReferralCode(normalized.id);
      } catch (codeErr) {
        console.error(`[user-service] Referral code for user ${normalized.id} failed:`, codeErr);
      }
    }

    await publishEvent("user.updated", {
      userId: normalized.id,
      role: normalized.role,
      assignedState: normalized.assignedState,
      assignedLga: normalized.assignedLga,
      assignedZone: normalized.assignedZone,
      isActive: normalized.isActive,
      blacklistReason: normalized.blacklistReason,
    });

    return res.json(normalized);
  } catch (err) {
    console.error("Error updating user:", err);
    return res.status(500).json({ error: "Internal server error" });
  }
});

// DELETE /users/:id
userRouter.delete("/:id", async (req: Request, res: Response) => {
  const caller = getCaller(req);
  if (!caller.isUserAdmin) {
    return res.status(403).json({ error: "Forbidden — insufficient role" });
  }
  try {
    const [target] = await db
      .select({ role: users.role, isActive: users.isActive })
      .from(users)
      .where(eq(users.id, req.params.id))
      .limit(1);
    if (!caller.isFullAdmin && target && ADMIN_MANAGED_ROLES.includes(String(target.role).toLowerCase())) {
      return res.status(403).json({ error: "Only an admin can deactivate admin, sub-admin or applicant-verifier accounts" });
    }
    // Never deactivate the last active admin (yourself included).
    if (isActiveAdmin(target) && (await countActiveAdmins()) <= 1) {
      return res.status(409).json({ error: LAST_ADMIN_ERROR });
    }
    const [deactivated] = await db
      .update(users)
      .set({ isActive: false, updatedAt: new Date() })
      .where(eq(users.id, req.params.id))
      .returning({ id: users.id });
    if (!deactivated) return res.status(404).json({ error: "User not found" });

    // auth-service owns login: without this event the person could keep
    // logging in. user.updated (not user.deactivated, which marks the
    // application revoked) so PATCH isActive=true can undo it later.
    await publishEvent("user.updated", { userId: deactivated.id, isActive: false });

    return res.json({ message: "User deactivated" });
  } catch (err) {
    console.error("Error deactivating user:", err);
    return res.status(500).json({ error: "Failed to deactivate user" });
  }
});

// ─────────────────────────────────────────────
// COHORTS
// ─────────────────────────────────────────────


// ─────────────────────────────────────────────
// COHORT ANALYTICS & PARTICIPANT DEMOGRAPHICS
// ─────────────────────────────────────────────

async function handleCohortAnalytics(cohortIdentifier: string | null, res: Response) {
  try {
    let targetCohort = null;
    const allCohorts = await db.select().from(cohorts).orderBy(cohorts.createdAt);

    if (cohortIdentifier && cohortIdentifier !== "active" && cohortIdentifier !== "all") {
      const [found] = await db.select().from(cohorts).where(eq(cohorts.id, cohortIdentifier)).limit(1);
      targetCohort = found || null;
    } else {
      // Find active cohort using authoritative rules:
      // 1. isActive === true AND current date is between startDate and endDate
      // 2. isActive === true ordered by startDate DESC, createdAt DESC
      const activeList = allCohorts.filter((c) => c.isActive);
      if (activeList.length > 0) {
        const now = new Date();
        const currentlyRunning = activeList.find((c) => {
          if (!c.startDate) return false;
          const s = new Date(c.startDate);
          const e = c.endDate ? new Date(c.endDate) : null;
          return s <= now && (!e || e >= now);
        });
        targetCohort = currentlyRunning || activeList[0];
      }
    }

    if (!targetCohort) {
      return res.json({
        activeCohort: null,
        message: "No active cohort found",
        allCohorts: allCohorts.map((c) => ({
          id: c.id,
          name: c.name,
          isActive: c.isActive,
          state: c.state,
          startDate: c.startDate,
          endDate: c.endDate,
        })),
        summary: {
          totalMembers: 0,
          totalGroups: 0,
          totalAssigned: 0,
          totalUnassigned: 0,
          reportingDenominator: 0,
          reportingTimestamp: new Date().toISOString(),
        },
        groups: [],
        unassigned: { count: 0, percentage: 0 },
        demographics: {
          gender: {
            male: { count: 0, percentage: 0 },
            female: { count: 0, percentage: 0 },
            unknown: { count: 0, percentage: 0 },
          },
          youth: {
            definition: "Ages 18–35 inclusive (National Youth Policy & African Youth Charter standard)",
            youth: { count: 0, percentage: 0 },
            olderAdults: { count: 0, percentage: 0 },
            unknown: { count: 0, percentage: 0 },
          },
        },
      });
    }

    // 1. Fetch distinct cohort members
    const memberRows = await db
      .select({
        id: users.id,
        email: users.email,
        firstName: users.firstName,
        lastName: users.lastName,
        role: users.role,
        isActive: users.isActive,
        gender: users.gender,
        age: users.age,
        enrolledAt: cohortMembers.enrolledAt,
      })
      .from(cohortMembers)
      .innerJoin(users, eq(users.id, cohortMembers.userId))
      .where(eq(cohortMembers.cohortId, targetCohort.id));

    // Deduplicate distinct users
    const userMap = new Map<string, (typeof memberRows)[0]>();
    for (const m of memberRows) {
      if (!userMap.has(m.id)) {
        userMap.set(m.id, m);
      }
    }
    const distinctMembers = Array.from(userMap.values());
    const totalMembers = distinctMembers.length;

    // 2. Fetch Groups belonging strictly to this cohort
    const cohortGroupList = await db
      .select()
      .from(groups)
      .where(eq(groups.cohortId, targetCohort.id))
      .orderBy(groups.name);

    // 3. Fetch Group Memberships
    let groupMemberRows: { groupId: string; userId: string }[] = [];
    if (cohortGroupList.length > 0) {
      const groupIds = cohortGroupList.map((g) => g.id);
      groupMemberRows = await db
        .select({
          groupId: groupMembers.groupId,
          userId: groupMembers.userId,
        })
        .from(groupMembers)
        .where(inArray(groupMembers.groupId, groupIds));
    }

    const groupUserMap = new Map<string, Set<string>>();
    const assignedUserIds = new Set<string>();

    for (const g of cohortGroupList) {
      groupUserMap.set(g.id, new Set<string>());
    }

    for (const gm of groupMemberRows) {
      if (groupUserMap.has(gm.groupId)) {
        groupUserMap.get(gm.groupId)!.add(gm.userId);
      }
      assignedUserIds.add(gm.userId);
    }

    // Optional facilitators/coordinators per group
    const trainersByGroup = new Map<string, any[]>();
    try {
      if (cohortGroupList.length > 0) {
        const gtRows = await db
          .select({
            groupId: groupTrainers.groupId,
            trainerId: users.id,
            name: sql<string>`CONCAT(${users.firstName}, ' ', ${users.lastName})`,
            email: users.email,
            specialization: users.specialization,
            assignedDay: groupTrainers.assignedDay,
          })
          .from(groupTrainers)
          .innerJoin(users, eq(users.id, groupTrainers.trainerId))
          .where(inArray(groupTrainers.groupId, cohortGroupList.map((g) => g.id)));

        gtRows.forEach((tr) => {
          if (!trainersByGroup.has(tr.groupId)) trainersByGroup.set(tr.groupId, []);
          trainersByGroup.get(tr.groupId)!.push(tr);
        });
      }
    } catch {
      // Ignore if table does not exist
    }

    const groupsData = cohortGroupList.map((g) => {
      const userSet = groupUserMap.get(g.id) || new Set();
      const count = userSet.size;
      return {
        id: g.id,
        name: g.name,
        description: g.description,
        practicalDay: g.practicalDay,
        isActive: g.isActive,
        memberCount: count,
        percentage: totalMembers > 0 ? Number(((count / totalMembers) * 100).toFixed(1)) : 0,
        facilitators: trainersByGroup.get(g.id) || [],
      };
    });

    const unassignedCount = distinctMembers.filter((m) => !assignedUserIds.has(m.id)).length;

    // 4. Compute Demographic Breakdown
    let males = 0;
    let females = 0;
    let unknownGender = 0;

    let youth = 0;
    let olderAdults = 0;
    let unknownAge = 0;

    for (const m of distinctMembers) {
      const g = (m.gender || "").toLowerCase().trim();
      if (g === "male" || g === "m") {
        males++;
      } else if (g === "female" || g === "f") {
        females++;
      } else {
        unknownGender++;
      }

      const a = m.age;
      if (typeof a === "number" && !isNaN(a) && a >= 18 && a <= 35) {
        youth++;
      } else if (typeof a === "number" && !isNaN(a) && a > 35) {
        olderAdults++;
      } else {
        unknownAge++;
      }
    }

    return res.json({
      activeCohort: {
        id: targetCohort.id,
        name: targetCohort.name,
        description: targetCohort.description,
        state: targetCohort.state,
        startDate: targetCohort.startDate,
        endDate: targetCohort.endDate,
        isActive: targetCohort.isActive,
        status: targetCohort.isActive ? "active" : "inactive",
        lastRefreshedAt: new Date().toISOString(),
      },
      allCohorts: allCohorts.map((c) => ({
        id: c.id,
        name: c.name,
        isActive: c.isActive,
        state: c.state,
        startDate: c.startDate,
        endDate: c.endDate,
      })),
      summary: {
        totalMembers,
        totalGroups: cohortGroupList.length,
        totalAssigned: assignedUserIds.size,
        totalUnassigned: unassignedCount,
        reportingDenominator: totalMembers,
        reportingTimestamp: new Date().toISOString(),
      },
      groups: groupsData,
      unassigned: {
        count: unassignedCount,
        percentage: totalMembers > 0 ? Number(((unassignedCount / totalMembers) * 100).toFixed(1)) : 0,
      },
      demographics: {
        gender: {
          male: {
            count: males,
            percentage: totalMembers > 0 ? Number(((males / totalMembers) * 100).toFixed(1)) : 0,
          },
          female: {
            count: females,
            percentage: totalMembers > 0 ? Number(((females / totalMembers) * 100).toFixed(1)) : 0,
          },
          unknown: {
            count: unknownGender,
            percentage: totalMembers > 0 ? Number(((unknownGender / totalMembers) * 100).toFixed(1)) : 0,
          },
        },
        youth: {
          definition: "Ages 18–35 inclusive (National Youth Policy & African Youth Charter standard)",
          youth: {
            count: youth,
            percentage: totalMembers > 0 ? Number(((youth / totalMembers) * 100).toFixed(1)) : 0,
          },
          olderAdults: {
            count: olderAdults,
            percentage: totalMembers > 0 ? Number(((olderAdults / totalMembers) * 100).toFixed(1)) : 0,
          },
          unknown: {
            count: unknownAge,
            percentage: totalMembers > 0 ? Number(((unknownAge / totalMembers) * 100).toFixed(1)) : 0,
          },
        },
      },
    });
  } catch (err: any) {
    console.error("[handleCohortAnalytics] error:", err);
    return res.status(500).json({ error: "Failed to generate cohort analytics" });
  }
}

cohortRouter.get("/active/analytics", async (_req: Request, res: Response) => {
  return handleCohortAnalytics(null, res);
});

cohortRouter.get("/:id/analytics", async (req: Request, res: Response) => {
  return handleCohortAnalytics(req.params.id, res);
});

cohortRouter.get("/", async (_req: Request, res: Response) => {
  try {
    const all = await db.select().from(cohorts).orderBy(cohorts.createdAt);
    return res.json(all);
  } catch (err) {
    console.error("GET /cohorts error:", err);
    return res.status(500).json({ error: "Failed to fetch cohorts" });
  }
});

cohortRouter.get("/groups/:id", async (req: Request, res: Response) => {
  try {
    const id = req.params.id;
    const isUuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id);
    if (!isUuid) {
      return res.status(400).json({ error: "Invalid group ID format" });
    }

    const [group] = await db
      .select()
      .from(groups)
      .where(eq(groups.id, id))
      .limit(1);

    if (!group) return res.status(404).json({ error: "Group not found" });

    const members = await db
      .select({
        id: users.id,
        firstName: users.firstName,
        lastName: users.lastName,
        email: users.email,
        phone: users.phone,
        joinedAt: groupMembers.joinedAt,
      })
      .from(groupMembers)
      .innerJoin(users, eq(users.id, groupMembers.userId))
      .where(eq(groupMembers.groupId, group.id));

    return res.json({ ...group, members });
  } catch (err) {
    console.error("GET /cohorts/groups/:id error:", err);
    return res.status(500).json({ error: "Failed to fetch group" });
  }
});

cohortRouter.get("/:id", async (req: Request, res: Response) => {
  try {
    const id = req.params.id;
    const isUuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id);
    if (!isUuid) {
      return res.status(400).json({ error: "Invalid cohort ID format" });
    }

    const [cohort] = await db
      .select()
      .from(cohorts)
      .where(eq(cohorts.id, id))
      .limit(1);
    if (!cohort) return res.status(404).json({ error: "Cohort not found" });

    const members = await db
      .select({
        id: users.id,
        userId: users.id,
        cohortMemberId: cohortMembers.id,
        firstName: users.firstName,
        lastName: users.lastName,
        email: users.email,
        phone: users.phone,
        role: users.role,
        enrolledAt: cohortMembers.enrolledAt,
      })
      .from(cohortMembers)
      .innerJoin(users, eq(users.id, cohortMembers.userId))
      .where(eq(cohortMembers.cohortId, id));

    // A cohort that no longer takes new people (closed, inactive or ended) is
    // a past cohort; its members get the "{name} Member" badge.
    const isPastCohort = !acceptsNewMembers(cohort);
    const membersWithTags = ownMemberEntriesOnly(getCaller(req), members).map((m) => ({
      ...m,
      cohortName: cohort.name,
      ...pastCohortFields(isPastCohort ? { id: cohort.id, name: cohort.name } : null, cohort.name),
    }));

    return res.json({ ...cohort, isPastCohort, isCohort1: isPastCohort, members: membersWithTags });
  } catch (err) {
    console.error("GET /cohorts/:id error:", err);
    return res.status(500).json({ error: "Failed to fetch cohort" });
  }
});

cohortRouter.post("/", async (req: Request, res: Response) => {
  const schema = z.object({
    name: z.string().min(1),
    description: z.string().optional(),
    state: z.string().optional(),
    startDate: z.string().optional(),
    endDate: z.string().optional(),
  });

  const parsed = schema.safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ error: parsed.error.flatten() });

  const startDate = parsed.data.startDate ? new Date(parsed.data.startDate) : undefined;
  const endDate = parsed.data.endDate ? new Date(parsed.data.endDate) : undefined;
  if (startDate && isNaN(startDate.getTime())) return res.status(400).json({ error: "Invalid startDate" });
  if (endDate && isNaN(endDate.getTime())) return res.status(400).json({ error: "Invalid endDate" });

  try {
    const [cohort] = await db
      .insert(cohorts)
      .values({ ...parsed.data, startDate, endDate })
      .returning();
    return res.status(201).json(cohort);
  } catch {
    return res.status(500).json({ error: "Failed to create cohort" });
  }
});

cohortRouter.patch("/:id", async (req: Request, res: Response) => {
  try {
    const [existingCohort] = await db
      .select()
      .from(cohorts)
      .where(eq(cohorts.id, req.params.id))
      .limit(1);

    if (!existingCohort) return res.status(404).json({ error: "Cohort not found" });

    // Guard: a cohort that has been closed can't be reopened once a newer
    // cohort exists (e.g. Cohort 1 after Cohort 2 starts). Reopening the
    // newest cohort is still allowed, to undo an accidental close.
    const reopening =
      (req.body.status === "open" && existingCohort.status !== "open") ||
      (req.body.isActive === true && !existingCohort.isActive);
    if (reopening) {
      const [newer] = await db
        .select({ id: cohorts.id, name: cohorts.name })
        .from(cohorts)
        .where(sql`${cohorts.createdAt} > ${existingCohort.createdAt}`)
        .limit(1);
      if (newer) {
        return res.status(400).json({
          error: `${existingCohort.name} is closed and can't be reopened because a newer cohort (${newer.name}) exists.`,
        });
      }
    }

    const [updated] = await db
      .update(cohorts)
      .set({ ...req.body, updatedAt: new Date() })
      .where(eq(cohorts.id, req.params.id))
      .returning();

    return res.json(updated);
  } catch {
    return res.status(500).json({ error: "Failed to update cohort" });
  }
});

cohortRouter.post("/:id/enrol", async (req: Request, res: Response) => {
  const { userId, email } = req.body;
  if (!userId && !email) return res.status(400).json({ error: "userId or email required" });

  try {
    const [cohort] = await db
      .select()
      .from(cohorts)
      .where(eq(cohorts.id, req.params.id))
      .limit(1);

    if (!cohort) return res.status(404).json({ error: "Cohort not found" });

    // Only an open cohort takes new people (utils/cohortRules.ts)
    if (!acceptsNewMembers(cohort)) {
      return res.status(400).json({
        error: `${cohort.name} is closed to new enrolments. Enrol trainees into the current open cohort.`,
      });
    }

    let targetUserId = userId;
    if (!targetUserId && email) {
      const [foundUser] = await db
        .select({ id: users.id })
        .from(users)
        .where(eq(sql`LOWER(${users.email})`, String(email).toLowerCase().trim()))
        .limit(1);
      if (!foundUser) return res.status(404).json({ error: "User with this email not found" });
      targetUserId = foundUser.id;
    }

    const [existing] = await db
      .select()
      .from(cohortMembers)
      .where(and(eq(cohortMembers.userId, targetUserId), eq(cohortMembers.cohortId, req.params.id)))
      .limit(1);

    if (existing) {
      return res.status(200).json({ message: "User already enrolled in cohort", enrolment: existing });
    }

    // People from an earlier cohort (finished or not) may not join a new one
    let previousCohort;
    try {
      previousCohort = await findPreviousCohortForUser(targetUserId, req.params.id, {
        identityHeaders: identityHeadersFrom(req),
        requireLms: true,
      });
    } catch (checkErr) {
      console.error("POST /cohorts/:id/enrol previous-cohort check failed:", checkErr);
      return res.status(503).json({ error: "Couldn't confirm this person's cohort history right now. Please try again in a minute." });
    }
    if (previousCohort) {
      return res.status(409).json({
        error: `This person was already in ${previousCohort.name} and can't join a new cohort.`,
        previousCohort,
      });
    }

    const [enrolment] = await db
      .insert(cohortMembers)
      .values({ userId: targetUserId, cohortId: req.params.id })
      .returning();

    await publishEvent("user.enrolled", {
      userId: targetUserId,
      cohortId: req.params.id,
      enrolledAt: new Date().toISOString(),
    });

    return res.status(201).json(enrolment);
  } catch (err) {
    console.error("POST /cohorts/:id/enrol error:", err);
    return res.status(500).json({ error: "Failed to enrol user" });
  }
});

cohortRouter.post("/:id/groups", async (req: Request, res: Response) => {
  const schema = z.object({
    name: z.string().min(1),
    description: z.string().optional(),
    practicalDay: z.string().optional().nullable(),
    siteId: groupSiteIdField,
  });

  const parsed = schema.safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ error: parsed.error.flatten() });

  try {
    const [group] = await db
      .insert(groups)
      .values({ cohortId: req.params.id, ...parsed.data })
      .returning();
    return res.status(201).json(group);
  } catch (err) {
    console.error(err);
    return res.status(500).json({ error: "Failed to create group" });
  }
});

cohortRouter.patch("/:cohortId/groups/:groupId", async (req: Request, res: Response) => {
  const schema = z.object({
    name: z.string().min(1).optional(),
    description: z.string().optional().nullable(),
    practicalDay: z.string().optional().nullable(),
    siteId: groupSiteIdField,
  });

  const parsed = schema.safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ error: parsed.error.flatten() });

  const { groupId } = req.params;

  try {
    const [updated] = await db
      .update(groups)
      .set({ ...parsed.data, updatedAt: new Date() })
      .where(eq(groups.id, groupId))
      .returning();

    if (!updated) return res.status(404).json({ error: "Group not found" });
    return res.json(updated);
  } catch (err) {
    console.error(err);
    return res.status(500).json({ error: "Failed to update group" });
  }
});

cohortRouter.delete("/:cohortId/groups/:groupId", async (req: Request, res: Response) => {
  const { groupId } = req.params;
  try {
    await db.delete(groups).where(eq(groups.id, groupId));
    return res.json({ message: "Group deleted successfully" });
  } catch (err) {
    console.error(err);
    return res.status(500).json({ error: "Failed to delete group" });
  }
});

cohortRouter.get("/:id/groups", async (req: Request, res: Response) => {
  try {
    const id = req.params.id;
    const isUuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id);
    if (!isUuid) {
      return res.status(400).json({ error: "Invalid cohort ID format" });
    }

    const allGroups = await db
      .select()
      .from(groups)
      .where(eq(groups.cohortId, id))
      .orderBy(groups.createdAt)
      .catch((e) => {
        console.error("[GET /cohorts/:id/groups] Error fetching groups:", e);
        return [];
      });

    if (!allGroups || allGroups.length === 0) {
      return res.json([]);
    }

    const groupIds = allGroups.map((g) => g.id);

    // Batch fetch all members for these groups in 1 query
    const allMembers = await db
      .select({
        groupId: groupMembers.groupId,
        id: users.id,
        firstName: users.firstName,
        lastName: users.lastName,
        email: users.email,
        phone: users.phone,
        physicalSiteId: users.physicalSiteId,
        approvedRole: users.approvedRole,
        slotType: groupMembers.slotType,
        joinedAt: groupMembers.joinedAt,
      })
      .from(groupMembers)
      .innerJoin(users, eq(users.id, groupMembers.userId))
      .where(inArray(groupMembers.groupId, groupIds))
      .catch((e) => {
        console.error("[GET /cohorts/:id/groups] Error batch fetching members:", e);
        return [];
      });

    // Batch fetch all trainers for these groups in 1 query
    const allTrainers = await db
      .select({
        groupId: groupTrainers.groupId,
        id: users.id,
        assignmentId: groupTrainers.id,
        assignedDay: groupTrainers.assignedDay,
        firstName: users.firstName,
        lastName: users.lastName,
        email: users.email,
        phone: users.phone,
        specialization: users.specialization,
        passportPicture: users.passportPicture,
        passportUrl: users.passportUrl,
        avatarUrl: users.avatarUrl,
        assignedAt: groupTrainers.assignedAt,
      })
      .from(groupTrainers)
      .innerJoin(users, eq(users.id, groupTrainers.trainerId))
      .where(inArray(groupTrainers.groupId, groupIds))
      .catch((e) => {
        console.error("[GET /cohorts/:id/groups] Error batch fetching trainers:", e);
        return [];
      });

    const membersByGroup = new Map<string, any[]>();
    for (const m of allMembers) {
      const list = membersByGroup.get(m.groupId) || [];
      list.push(m);
      membersByGroup.set(m.groupId, list);
    }

    const trainersByGroup = new Map<string, any[]>();
    for (const t of allTrainers) {
      const list = trainersByGroup.get(t.groupId) || [];
      list.push(t);
      trainersByGroup.set(t.groupId, list);
    }

    const caller = getCaller(req);
    const groupsWithMembers = allGroups.map((group) => {
      const members = membersByGroup.get(group.id) || [];
      const trainers = trainersByGroup.get(group.id) || [];
      return {
        ...group,
        // Counted before filtering, so seat numbers stay correct for everyone.
        memberCount: members.length,
        members: ownMemberEntriesOnly(caller, members),
        trainers: withoutContactDetails(caller, trainers),
      };
    });

    return res.json(groupsWithMembers);
  } catch (err: any) {
    console.error("GET /cohorts/:id/groups error:", err);
    return res.status(500).json({ error: "Failed to fetch groups" });
  }
});

cohortRouter.post("/:cohortId/groups/:groupId/members", async (req: Request, res: Response) => {
  const schema = z.object({
    userId: z.string().uuid(),
    // Leave out to get a trainee place if the person's track has room, else a proxy place.
    slotType: z.enum(["trainee", "proxy"]).optional(),
    // The group is at a different location from the person's training site;
    // the admin has confirmed it (e.g. the trainee moved).
    allowOtherSite: z.boolean().optional().default(false),
  });
  const parsed = schema.safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ error: parsed.error.flatten() });

  const { cohortId, groupId } = req.params;
  const { userId, slotType: requestedSlot, allowOtherSite } = parsed.data;

  try {
    // Group and capacity checks come before any enrolment, so a full group
    // doesn't leave the person half-added.
    const [group] = await db
      .select()
      .from(groups)
      .where(eq(groups.id, groupId))
      .limit(1);

    if (!group || group.cohortId !== cohortId) {
      return res.status(400).json({ error: "Group does not belong to this cohort" });
    }

    const [alreadyMember] = await db
      .select()
      .from(groupMembers)
      .where(and(eq(groupMembers.groupId, groupId), eq(groupMembers.userId, userId)))
      .limit(1);

    if (alreadyMember) {
      return res.status(200).json({ message: "User is already a member of this group", member: alreadyMember });
    }

    const [person] = await db
      .select({ approvedRole: users.approvedRole, physicalSiteId: users.physicalSiteId })
      .from(users)
      .where(eq(users.id, userId))
      .limit(1);
    if (!person) return res.status(404).json({ error: "User not found" });

    // A group at a location only takes people training at that location,
    // unless the admin confirms the exception.
    if (group.siteId && normaliseSiteId(person.physicalSiteId) !== normaliseSiteId(group.siteId) && !allowOtherSite) {
      const groupSite = siteById(group.siteId);
      const personSite = siteById(person.physicalSiteId);
      return res.status(409).json({
        error: personSite
          ? `This person trains at ${personSite.name}, but ${group.name} is at ${groupSite?.name || group.siteId}.`
          : `This person has no training location recorded, and ${group.name} is at ${groupSite?.name || group.siteId}.`,
        code: "wrong_site",
        groupSiteId: group.siteId,
        personSiteId: person.physicalSiteId || null,
      });
    }

    const track = trackFromRole(person.approvedRole);
    const seats = await loadSeatGroup(group);
    const slotType = chooseSlot(seats, track, requestedSlot);
    if (!slotType) {
      const reason =
        requestedSlot === "proxy"
          ? `${group.name}'s ${seats.proxyCapacity} proxy places are all taken.`
          : requestedSlot === "trainee"
            ? `${group.name} has no trainee place left for ${TRACK_LABELS[track]}.`
            : `${group.name} is full. ${noPlaceReason(seats, track)}`;
      return res.status(409).json({ error: `${reason} Choose another group.`, code: "group_full" });
    }

    const [cohortMember] = await db
      .select()
      .from(cohortMembers)
      .where(and(eq(cohortMembers.userId, userId), eq(cohortMembers.cohortId, cohortId)))
      .limit(1);

    // Auto-enrol user into cohort if not already enrolled — but never someone
    // from an earlier cohort (same rule as approval and manual enrol)
    if (!cohortMember) {
      let previousCohort;
      try {
        previousCohort = await findPreviousCohortForUser(userId, cohortId, {
          identityHeaders: identityHeadersFrom(req),
          requireLms: true,
        });
      } catch (checkErr) {
        console.error("POST group members previous-cohort check failed:", checkErr);
        return res.status(503).json({ error: "Couldn't confirm this person's cohort history right now. Please try again in a minute." });
      }
      if (previousCohort) {
        return res.status(409).json({
          error: `This person was already in ${previousCohort.name} and can't be added to a group in another cohort.`,
          previousCohort,
        });
      }
      try {
        await db.insert(cohortMembers).values({ cohortId, userId });
        await publishEvent("user.enrolled", {
          userId,
          cohortId,
          enrolledAt: new Date().toISOString(),
        });
      } catch (enrolErr) {
        console.error("Auto-enrolling into cohort before group assignment notice:", enrolErr);
      }
    }

    const [member] = await db
      .insert(groupMembers)
      .values({ groupId, userId, slotType })
      .returning();

    return res.status(201).json(member);
  } catch (err) {
    console.error(err);
    return res.status(500).json({ error: "Failed to add user to group" });
  }
});

// PATCH /cohorts/:cohortId/groups/:groupId/members/:userId  { slotType }
// Moves a member between a trainee place and a proxy place in the same group.
cohortRouter.patch("/:cohortId/groups/:groupId/members/:userId", async (req: Request, res: Response) => {
  const parsed = z.object({ slotType: z.enum(["trainee", "proxy"]) }).safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ error: parsed.error.flatten() });

  const { cohortId, groupId, userId } = req.params;
  const { slotType } = parsed.data;

  try {
    const [group] = await db.select().from(groups).where(eq(groups.id, groupId)).limit(1);
    if (!group || group.cohortId !== cohortId) {
      return res.status(400).json({ error: "Group does not belong to this cohort" });
    }

    const [membership] = await db
      .select({ slotType: groupMembers.slotType, approvedRole: users.approvedRole })
      .from(groupMembers)
      .innerJoin(users, eq(users.id, groupMembers.userId))
      .where(and(eq(groupMembers.groupId, groupId), eq(groupMembers.userId, userId)))
      .limit(1);
    if (!membership) return res.status(404).json({ error: "This person is not in this group" });

    const current: SlotType = membership.slotType === "proxy" ? "proxy" : "trainee";
    if (current === slotType) return res.json({ message: "No change", slotType });

    const track = trackFromRole(membership.approvedRole);
    const seats = await loadSeatGroup(group);
    release(seats, track, current);
    if (!chooseSlot(seats, track, slotType)) {
      return res.status(409).json({
        error:
          slotType === "proxy"
            ? `${group.name}'s ${seats.proxyCapacity} proxy places are all taken.`
            : `${group.name} has no trainee place left for ${TRACK_LABELS[track]}.`,
        code: "group_full",
      });
    }

    await db
      .update(groupMembers)
      .set({ slotType })
      .where(and(eq(groupMembers.groupId, groupId), eq(groupMembers.userId, userId)));
    return res.json({ message: "Place updated", slotType });
  } catch (err) {
    console.error("PATCH group member slot error:", err);
    return res.status(500).json({ error: "Failed to update this person's place" });
  }
});

// POST /cohorts/:id/groups/auto-allocate
// Body: { dryRun?: boolean = true, mode?: "keep" | "reset" = "keep", includeNotSetUp?: boolean = true }
//
// Practical groups belong to a physical location. config/practical-sites.json
// says how many groups each location has (e.g. LAUTECH Ogbomoso 5, University
// of Ibadan 5, NAPRI Shika 31). This makes sure those groups exist, named
// "<location> – Group A", B, … Z, AA, AB, …, then seats every trainee of the
// cohort who isn't in a group yet into a group AT THEIR OWN training location
// (users.physical_site_id), following the capacity and track rules in
// groupAllocation.ts.
//   keep  — people already in a group stay where they are (their practical
//           day doesn't change); only trainees without a group are placed.
//   reset — memberships of the locations' groups are cleared and everyone is
//           re-seated at their own location.
// Groups with no location, and groups beyond a location's configured count,
// are left untouched and their members aren't re-placed: admins give those
// groups a location (or move people) by hand.
// dryRun (the default) changes nothing and returns the same summary, so admins
// can review it first. Nobody is dropped silently: anyone who can't be seated
// (no location, a location with no groups, or full groups) is listed with the
// reason.
cohortRouter.post("/:id/groups/auto-allocate", async (req: Request, res: Response) => {
  const parsed = z
    .object({
      dryRun: z.boolean().optional().default(true),
      mode: z.enum(["keep", "reset"]).optional().default("keep"),
      includeNotSetUp: z.boolean().optional().default(true),
    })
    .safeParse(req.body ?? {});
  if (!parsed.success) return res.status(400).json({ error: parsed.error.flatten() });
  const { dryRun, mode, includeNotSetUp } = parsed.data;

  const cohortId = req.params.id;
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(cohortId)) {
    return res.status(400).json({ error: "Invalid cohort ID format" });
  }

  try {
    const [cohort] = await db.select().from(cohorts).where(eq(cohorts.id, cohortId)).limit(1);
    if (!cohort) return res.status(404).json({ error: "Cohort not found" });

    // 1. Each location's configured groups: existing ones matched by location
    //    and code ("Group C" at that location), the rest to be created.
    const existingGroups = await db.select().from(groups).where(eq(groups.cohortId, cohortId));
    const existingById = new Map(existingGroups.map((g) => [g.id, g]));
    const existingByKey = new Map<string, (typeof existingGroups)[number]>();
    for (const g of existingGroups) {
      const site = siteById(g.siteId);
      const code = groupLetter(g.name);
      if (!site || !code || !isConfiguredCode(site, code)) continue;
      const k = `${site.id}:${code}`;
      if (!existingByKey.has(k)) existingByKey.set(k, g);
    }

    interface PlanGroup {
      key: string; // real id, or "new:<site>:<code>" for a group that will be created
      site: PracticalSite;
      code: string;
      name: string;
      practicalDay: string;
      isNew: boolean;
      seats: SeatGroup;
      sites: Record<string, number>; // members' own training locations (should be one)
    }
    const planGroups: PlanGroup[] = [];
    for (const site of PRACTICAL_SITES) {
      for (const code of siteGroupCodes(site)) {
        const g = existingByKey.get(`${site.id}:${code}`);
        const key = g ? g.id : `new:${site.id}:${code}`;
        planGroups.push({
          key,
          site,
          code,
          name: g ? g.name : siteGroupName(site, code),
          practicalDay: (g?.practicalDay && g.practicalDay !== "To be decided" ? g.practicalDay : null) || defaultPracticalDay(code),
          isNew: !g,
          seats: newSeatGroup(key, g?.traineeCapacity ?? DEFAULT_TRAINEE_CAPACITY, g?.proxyCapacity ?? DEFAULT_PROXY_CAPACITY),
          sites: {},
        });
      }
    }
    const planByKey = new Map(planGroups.map((p) => [p.key, p]));
    const plannedGroupIds = planGroups.filter((p) => !p.isNew).map((p) => p.key);

    // 2. Current members of every group in this cohort.
    const allGroupIds = existingGroups.map((g) => g.id);
    const currentMembers = allGroupIds.length
      ? await db
          .select({
            groupId: groupMembers.groupId,
            userId: groupMembers.userId,
            slotType: groupMembers.slotType,
            approvedRole: users.approvedRole,
            physicalSiteId: users.physicalSiteId,
            firstName: users.firstName,
            lastName: users.lastName,
            email: users.email,
            isActive: users.isActive,
          })
          .from(groupMembers)
          .innerJoin(users, eq(users.id, groupMembers.userId))
          .where(inArray(groupMembers.groupId, allGroupIds))
      : [];

    // Who is already seated (and stays seated) after this run.
    const seatedUserIds = new Set<string>();
    const slotChanges: { userId: string; groupId: string; slotType: SlotType }[] = [];
    const overCapacity: { userId: string; groupId: string }[] = [];
    // Kept members whose own training location differs from their group's.
    const wrongLocation: { userId: string; groupId: string; personSiteId: string | null }[] = [];
    // Members of groups with no location (counted once per person).
    const inGroupsWithoutLocation = new Set<string>();

    for (const m of currentMembers) {
      const plan = planByKey.get(m.groupId);
      if (!plan) {
        // A group with no location, or beyond its location's configured
        // count: untouched, and its members aren't re-placed.
        seatedUserIds.add(m.userId);
        const g = existingById.get(m.groupId);
        if (g && !siteById(g.siteId)) inGroupsWithoutLocation.add(m.userId);
        continue;
      }
      if (mode === "reset") continue; // cleared below; they'll be re-seated

      seatedUserIds.add(m.userId);
      const track = trackFromRole(m.approvedRole);
      const current: SlotType = m.slotType === "proxy" ? "proxy" : "trainee";
      const slot = chooseSlot(plan.seats, track, current) ?? chooseSlot(plan.seats, track);
      if (slot) {
        occupy(plan.seats, track, slot);
        if (slot !== current) slotChanges.push({ userId: m.userId, groupId: m.groupId, slotType: slot });
      } else {
        // Already in the group beyond its limits (seated before limits existed).
        // They stay where they are; admins see them listed.
        overCapacity.push({ userId: m.userId, groupId: m.groupId });
      }
      const ownSite = siteById(m.physicalSiteId);
      if (ownSite?.id !== plan.site.id) {
        wrongLocation.push({ userId: m.userId, groupId: m.groupId, personSiteId: m.physicalSiteId || null });
      }
      const siteKey = ownSite?.id || "unassigned";
      plan.sites[siteKey] = (plan.sites[siteKey] || 0) + 1;
    }

    // 3. The cohort's trainees who still need a group.
    const traineeConditions = [
      eq(cohortMembers.cohortId, cohortId),
      eq(users.role, "trainee" as any),
      eq(users.isCooperativeOnly, false),
      isNull(users.blacklistReason),
    ];
    if (!includeNotSetUp) traineeConditions.push(eq(users.isActive, true));

    const trainees = await db
      .select({
        id: users.id,
        firstName: users.firstName,
        lastName: users.lastName,
        email: users.email,
        isActive: users.isActive,
        approvedRole: users.approvedRole,
        physicalSiteId: users.physicalSiteId,
      })
      .from(cohortMembers)
      .innerJoin(users, eq(users.id, cohortMembers.userId))
      .where(and(...traineeConditions));

    const traineeById = new Map(trainees.map((t) => [t.id, t]));
    const memberById = new Map(currentMembers.map((m) => [m.userId, m]));

    // Sort the people to place by their own location. Anyone who can't go to
    // a location's groups is listed now with the reason.
    const unplaced: { userId: string; track: TrackKey; reason: string }[] = [];
    const toPlaceBySite = new Map<string, { userId: string; track: TrackKey }[]>();
    let noLocationCount = 0;
    for (const t of trainees) {
      if (seatedUserIds.has(t.id)) continue;
      const track = trackFromRole(t.approvedRole);
      const site = siteById(t.physicalSiteId);
      if (!site) {
        noLocationCount += 1;
        unplaced.push({
          userId: t.id,
          track,
          reason: t.physicalSiteId?.trim()
            ? `Their training location "${t.physicalSiteId}" is not one of the practical locations. Set a valid location, then run this again.`
            : "No training location recorded. Set their location, then run this again.",
        });
        continue;
      }
      if (site.groupCount === 0) {
        unplaced.push({ userId: t.id, track, reason: `${site.name} has no practical groups.` });
        continue;
      }
      const list = toPlaceBySite.get(site.id) || [];
      list.push({ userId: t.id, track });
      toPlaceBySite.set(site.id, list);
    }

    // reset mode: people cleared from the locations' groups who won't be
    // re-seated (not a trainee of this cohort, or excluded by includeNotSetUp).
    const droppedByReset =
      mode === "reset"
        ? [...new Set(currentMembers.filter((m) => planByKey.has(m.groupId) && !traineeById.has(m.userId) && !seatedUserIds.has(m.userId)).map((m) => m.userId))]
        : [];

    // 4. Seat them, one location at a time, only into that location's groups.
    const placements: { userId: string; groupId: string; slotType: SlotType }[] = [];
    for (const site of PRACTICAL_SITES) {
      const people = toPlaceBySite.get(site.id);
      if (!people?.length) continue;
      const sitePlans = planGroups.filter((p) => p.site.id === site.id);
      const result = allocate(sitePlans.map((p) => p.seats), people);
      placements.push(...result.placements);
      unplaced.push(...result.unplaced.map((u) => ({ userId: u.userId, track: u.track, reason: `${site.name}: ${u.reason}` })));
      for (const pl of result.placements) {
        const plan = planByKey.get(pl.groupId)!;
        plan.sites[site.id] = (plan.sites[site.id] || 0) + 1;
      }
    }

    // 5. Apply (unless this is a preview).
    if (!dryRun) {
      await db.transaction(async (tx) => {
        const realIdForKey = new Map<string, string>();
        for (const p of planGroups) {
          if (p.isNew) {
            const [created] = await tx
              .insert(groups)
              .values({
                cohortId,
                name: p.name,
                siteId: p.site.id,
                practicalDay: p.practicalDay,
                traineeCapacity: p.seats.traineeCapacity,
                proxyCapacity: p.seats.proxyCapacity,
              })
              .returning({ id: groups.id });
            realIdForKey.set(p.key, created.id);
          } else {
            realIdForKey.set(p.key, p.key);
            const existing = existingById.get(p.key)!;
            if (!existing.practicalDay || existing.practicalDay === "To be decided") {
              await tx.update(groups).set({ practicalDay: p.practicalDay, updatedAt: new Date() }).where(eq(groups.id, p.key));
            }
          }
        }

        if (mode === "reset" && plannedGroupIds.length) {
          await tx.delete(groupMembers).where(inArray(groupMembers.groupId, plannedGroupIds));
        }

        for (const c of slotChanges) {
          await tx
            .update(groupMembers)
            .set({ slotType: c.slotType })
            .where(and(eq(groupMembers.groupId, c.groupId), eq(groupMembers.userId, c.userId)));
        }

        const rows = placements.map((pl) => ({
          groupId: realIdForKey.get(pl.groupId)!,
          userId: pl.userId,
          slotType: pl.slotType,
        }));
        for (let i = 0; i < rows.length; i += 500) {
          await tx.insert(groupMembers).values(rows.slice(i, i + 500));
        }
      });
    }

    // 6. Summary for the admin page.
    const person = (userId: string) => {
      const t = traineeById.get(userId) || memberById.get(userId);
      return t
        ? { name: `${t.firstName} ${t.lastName}`.trim(), email: t.email, accountSetUp: t.isActive }
        : { name: "", email: "", accountSetUp: null };
    };
    const groupName = (key: string) => planByKey.get(key)?.name || existingById.get(key)?.name || "Another group";
    const plannedSiteOf = (groupKey: string) => planByKey.get(groupKey)?.site.id;

    return res.json({
      dryRun,
      mode,
      includeNotSetUp,
      cohort: { id: cohort.id, name: cohort.name },
      rules: {
        traineeCapacity: DEFAULT_TRAINEE_CAPACITY,
        proxyCapacity: DEFAULT_PROXY_CAPACITY,
        trackCaps: TRACK_CAPS,
        trackLabels: TRACK_LABELS,
      },
      totals: {
        trainees: trainees.length,
        alreadyInGroup: trainees.filter((t) => seatedUserIds.has(t.id)).length,
        placedNow: placements.length,
        placedAsProxy: placements.filter((p) => p.slotType === "proxy").length,
        unplaced: unplaced.length,
        noLocation: noLocationCount,
        wrongLocation: wrongLocation.length,
        inGroupsWithoutLocation: inGroupsWithoutLocation.size,
        groupsToCreate: planGroups.filter((p) => p.isNew).length,
        totalTraineePlaces: planGroups.reduce((n, p) => n + p.seats.traineeCapacity, 0),
        totalProxyPlaces: planGroups.reduce((n, p) => n + p.seats.proxyCapacity, 0),
      },
      // One row per physical location.
      locations: PRACTICAL_SITES.map((site) => {
        const sitePlans = planGroups.filter((p) => p.site.id === site.id);
        return {
          id: site.id,
          name: site.name,
          groupCount: site.groupCount,
          groupsToCreate: sitePlans.filter((p) => p.isNew).length,
          trainees: trainees.filter((t) => siteById(t.physicalSiteId)?.id === site.id).length,
          placedNow: placements.filter((pl) => plannedSiteOf(pl.groupId) === site.id).length,
          seated: sitePlans.reduce((n, p) => n + p.seats.traineeTotal + p.seats.proxyTotal, 0),
          traineePlaces: sitePlans.reduce((n, p) => n + p.seats.traineeCapacity, 0),
          proxyPlaces: sitePlans.reduce((n, p) => n + p.seats.proxyCapacity, 0),
        };
      }),
      groups: planGroups.map((p) => ({
        id: p.isNew ? null : p.key,
        name: p.name,
        siteId: p.site.id,
        siteName: p.site.name,
        code: p.code,
        practicalDay: p.practicalDay,
        isNew: p.isNew,
        traineeTotal: p.seats.traineeTotal,
        traineeCapacity: p.seats.traineeCapacity,
        proxyTotal: p.seats.proxyTotal,
        proxyCapacity: p.seats.proxyCapacity,
        byTrack: p.seats.traineeByTrack,
        sites: p.sites,
      })),
      unplaced: unplaced.map((u) => ({ userId: u.userId, ...person(u.userId), track: u.track, reason: u.reason })),
      overCapacity: overCapacity.map((o) => ({ userId: o.userId, ...person(o.userId), group: groupName(o.groupId) })),
      wrongLocation: wrongLocation.map((w) => ({
        userId: w.userId,
        ...person(w.userId),
        group: groupName(w.groupId),
        ownLocation: siteById(w.personSiteId)?.name || null,
      })),
      droppedByReset: droppedByReset.length,
      slotChanges: slotChanges.length,
    });
  } catch (err) {
    console.error("POST /cohorts/:id/groups/auto-allocate error:", err);
    return res.status(500).json({ error: "Failed to allocate groups" });
  }
});

cohortRouter.delete("/:cohortId/groups/:groupId/members/:userId", async (req: Request, res: Response) => {
  const { groupId, userId } = req.params;
  if (!groupId || !userId) {
    return res.status(400).json({ error: "Missing required route parameters" });
  }
  try {
    await db
      .delete(groupMembers)
      .where(and(eq(groupMembers.groupId, groupId), eq(groupMembers.userId, userId)));
    return res.json({ message: "Member removed from group" });
  } catch {
    return res.status(500).json({ error: "Failed to remove member from group" });
  }
});

// POST /cohorts/:cohortId/groups/:groupId/trainers
cohortRouter.post("/:cohortId/groups/:groupId/trainers", async (req: Request, res: Response) => {
  const schema = z.object({
    trainerId: z.string().uuid(),
    assignedDay: z.string().optional(),
  });
  const parsed = schema.safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ error: parsed.error.flatten() });

  const { cohortId, groupId } = req.params;
  const { trainerId, assignedDay } = parsed.data;

  try {
    const [trainerUser] = await db
      .select()
      .from(users)
      .where(eq(users.id, trainerId))
      .limit(1);

    if (!trainerUser || (trainerUser.role !== "trainer" && trainerUser.role !== "lead_trainer")) {
      return res.status(400).json({ error: "User must be a Trainer or Lead Trainer" });
    }

    const [group] = await db
      .select()
      .from(groups)
      .where(eq(groups.id, groupId))
      .limit(1);

    if (!group || group.cohortId !== cohortId) {
      return res.status(400).json({ error: "Group does not belong to this cohort" });
    }

    const effectiveDay = assignedDay?.trim() || group.practicalDay || "Practical Day";

    const [alreadyAssigned] = await db
      .select()
      .from(groupTrainers)
      .where(
        and(
          eq(groupTrainers.groupId, groupId),
          eq(groupTrainers.trainerId, trainerId),
          eq(groupTrainers.assignedDay, effectiveDay)
        )
      )
      .limit(1);

    if (alreadyAssigned) {
      return res.status(409).json({ error: `Trainer is already assigned to this group on ${effectiveDay}` });
    }

    const [assignment] = await db
      .insert(groupTrainers)
      .values({ groupId, trainerId, assignedDay: effectiveDay })
      .returning();

    // Fetch cohort details for notification
    const [cohort] = await db.select().from(cohorts).where(eq(cohorts.id, cohortId)).limit(1);

    const specText = trainerUser.specialization ? ` (Specialization: ${trainerUser.specialization})` : "";

    await publishEvent("application.custom_email_requested", {
      email: trainerUser.email,
      firstName: trainerUser.firstName,
      lastName: trainerUser.lastName,
      subject: `📅 Practical Teaching Assignment: ${group.name} (${effectiveDay})`,
      body: `Dear Trainer ${trainerUser.firstName},\n\nYou have been selected by Oriyon Administration to teach ${cohort?.name || "EEWYLA Cohort"} - ${group.name} on ${effectiveDay}${specText}.\n\nPlease log into your Trainer Portal to review your teaching schedule and practical details.\n\nBest regards,\nOriyon International Ecosystem Management`,
    }).catch((e) => console.warn("Failed to publish trainer assignment email event", e));

    return res.status(201).json({ ...assignment, specialization: trainerUser.specialization });
  } catch (err) {
    console.error("POST /groups/:groupId/trainers error:", err);
    return res.status(500).json({ error: "Failed to assign trainer to group" });
  }
});

// DELETE /cohorts/:cohortId/groups/:groupId/trainers/:trainerId
cohortRouter.delete("/:cohortId/groups/:groupId/trainers/:trainerId", async (req: Request, res: Response) => {
  const { groupId, trainerId } = req.params;
  const assignedDay = req.query.assignedDay as string | undefined;
  const assignmentId = req.query.assignmentId as string | undefined;

  if (!groupId || !trainerId) {
    return res.status(400).json({ error: "Missing required parameters" });
  }
  try {
    const conditions = [eq(groupTrainers.groupId, groupId), eq(groupTrainers.trainerId, trainerId)];
    if (assignmentId) {
      conditions.push(eq(groupTrainers.id, assignmentId));
    } else if (assignedDay) {
      conditions.push(eq(groupTrainers.assignedDay, assignedDay));
    }

    await db
      .delete(groupTrainers)
      .where(and(...conditions));
    return res.json({ message: "Trainer removed from group" });
  } catch {
    return res.status(500).json({ error: "Failed to remove trainer from group" });
  }
});

// POST /cohorts/:id/notify-group-assignment  { timeRange?, dryRun? }
//
// Emails each trainee of the cohort their practical group, day, time and the
// physical location OF THEIR GROUP (groups.site_id → config/practical-sites.json).
// Nobody gets a guessed location: people with no group, or whose group has no
// location yet, are not emailed and are listed in `skipped` with the reason.
// (A "location" field in the body, sent by older admin pages, is ignored.)
cohortRouter.post("/:id/notify-group-assignment", async (req: Request, res: Response) => {
  const schema = z.object({
    timeRange: z.string().trim().min(1).max(100).optional().default("9:00 AM - 5:00 PM"),
    dryRun: z.boolean().optional().default(false),
  });

  const parsed = schema.safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ error: parsed.error.flatten() });

  const cohortId = req.params.id;
  const { timeRange, dryRun } = parsed.data;

  try {
    const [cohort] = await db
      .select()
      .from(cohorts)
      .where(eq(cohorts.id, cohortId))
      .limit(1);

    if (!cohort) {
      return res.status(404).json({ error: "Cohort not found" });
    }

    // Fetch all members enrolled in this cohort
    const enrolledUsers = await db
      .select({
        id: users.id,
        email: users.email,
        firstName: users.firstName,
        lastName: users.lastName,
        role: users.role,
      })
      .from(cohortMembers)
      .innerJoin(users, eq(users.id, cohortMembers.userId))
      .where(eq(cohortMembers.cohortId, cohortId));

    // Groups in this cohort, with their location
    const cohortGroups = await db
      .select()
      .from(groups)
      .where(eq(groups.cohortId, cohortId));

    type GroupInfo = { name: string; practicalDay?: string | null; location: string | null };
    const groupMap = new Map<string, GroupInfo>(
      cohortGroups.map((g) => [g.id, { name: g.name, practicalDay: g.practicalDay, location: siteById(g.siteId)?.name || null }])
    );

    // Memberships of this cohort's groups only
    const cohortGroupIds = cohortGroups.map((g) => g.id);
    const memberships = cohortGroupIds.length
      ? await db
          .select({ userId: groupMembers.userId, groupId: groupMembers.groupId })
          .from(groupMembers)
          .where(inArray(groupMembers.groupId, cohortGroupIds))
      : [];

    const userGroupMap = new Map<string, GroupInfo>();
    for (const gm of memberships) {
      const g = groupMap.get(gm.groupId);
      if (g) userGroupMap.set(gm.userId, g);
    }

    const recipients: {
      id: string; email: string; firstName: string; lastName: string;
      groupName: string; practicalDay?: string; location: string;
    }[] = [];
    const skipped: { email: string; name: string; group: string | null; reason: string }[] = [];

    for (const u of enrolledUsers) {
      const g = userGroupMap.get(u.id);
      const name = `${u.firstName} ${u.lastName}`.trim();
      if (!g) {
        skipped.push({ email: u.email, name, group: null, reason: "Not in a practical group yet" });
        continue;
      }
      if (!g.location) {
        skipped.push({ email: u.email, name, group: g.name, reason: "Their group has no physical location yet" });
        continue;
      }
      recipients.push({
        id: u.id,
        email: u.email,
        firstName: u.firstName,
        lastName: u.lastName,
        groupName: g.name,
        practicalDay: g.practicalDay || undefined,
        location: g.location,
      });
    }

    if (!dryRun) {
      for (const recipient of recipients) {
        await publishEvent("cohort.group_notification_requested", {
          email: recipient.email,
          firstName: recipient.firstName,
          lastName: recipient.lastName,
          cohortName: cohort.name,
          groupName: recipient.groupName,
          practicalDay: recipient.practicalDay,
          location: recipient.location,
          timeRange,
        });
      }
    }

    const byLocation: Record<string, number> = {};
    for (const r of recipients) byLocation[r.location] = (byLocation[r.location] || 0) + 1;

    return res.json({
      message: dryRun
        ? `Dry run: Ready to notify ${recipients.length} trainees in ${cohort.name}` +
          (skipped.length ? ` (${skipped.length} not emailed — see the list)` : "")
        : `Dispatched group & physical training notifications to ${recipients.length} trainees in ${cohort.name}` +
          (skipped.length ? ` (${skipped.length} not emailed — see the list)` : ""),
      count: recipients.length,
      cohortName: cohort.name,
      timeRange,
      byLocation,
      dryRun,
      recipients: recipients.map((r) => ({
        email: r.email,
        name: `${r.firstName} ${r.lastName}`,
        group: r.groupName,
        location: r.location,
        practicalDay: r.practicalDay || "N/A",
      })),
      skipped,
    });
  } catch (err) {
    console.error("POST /cohorts/:id/notify-group-assignment error:", err);
    return res.status(500).json({ error: "Failed to dispatch group notifications" });
  }
});

// GET /users/trainers/my-schedules
userRouter.get("/trainers/my-schedules", async (req: Request, res: Response) => {
  try {
    const rawHeaderUserId = req.headers["x-user-id"] as string | undefined;
    const rawHeaderEmail = req.headers["x-user-email"] as string | undefined;

    let trainerId = rawHeaderUserId || null;

    if (!trainerId && rawHeaderEmail) {
      const [userMatch] = await db.select().from(users).where(eq(users.email, rawHeaderEmail)).limit(1);
      if (userMatch) trainerId = userMatch.id;
    }

    if (!trainerId) {
      return res.status(400).json({ error: "Missing trainer user session" });
    }

    const assignments = await db
      .select({
        groupId: groups.id,
        groupName: groups.name,
        practicalDay: groups.practicalDay,
        assignedDay: groupTrainers.assignedDay,
        assignmentId: groupTrainers.id,
        cohortId: groups.cohortId,
        cohortName: cohorts.name,
        cohortState: cohorts.state,
        assignedAt: groupTrainers.assignedAt,
      })
      .from(groupTrainers)
      .innerJoin(groups, eq(groups.id, groupTrainers.groupId))
      .leftJoin(cohorts, eq(cohorts.id, groups.cohortId))
      .where(eq(groupTrainers.trainerId, trainerId));

    const schedulesWithCounts = await Promise.all(
      assignments.map(async (item) => {
        const members = await db
          .select({ id: groupMembers.id })
          .from(groupMembers)
          .where(eq(groupMembers.groupId, item.groupId));
        return {
          ...item,
          studentCount: members.length,
        };
      })
    );

    return res.json(schedulesWithCounts);
  } catch (err) {
    console.error("GET /trainers/my-schedules error:", err);
    return res.status(500).json({ error: "Failed to fetch trainer schedules" });
  }
});