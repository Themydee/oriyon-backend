// src/utils/referralStats.ts
//
// Numbers per referral code: link opens, unique visitors, applications by
// status, qualifying applicants and the commission they earn.
//
// The commission rate and which statuses qualify come from
// src/config/referral-commission.json (a business value Oriyon decides, not
// code). The amount is calculated for display only: nothing records money as
// owed or paid. Paying out needs a payments ledger (CLAUDE.md, Data Rules).

import { z } from "zod";
import { and, eq, sql, count, inArray } from "drizzle-orm";
import { db } from "../index";
import { applications, referralClicks } from "../db/schema";
import commissionFile from "../config/referral-commission.json";

const STATUSES = ["pending", "shortlisted", "approved", "rejection_review", "rejected", "archived"] as const;

const commissionSchema = z.object({
  version: z.string().min(1),
  confirmed: z.boolean(),
  currency: z.string().min(3).max(3),
  ratePerApplicant: z.number().min(0),
  qualifyingStatuses: z.array(z.enum(STATUSES)).min(1),
});

export type CommissionConfig = z.infer<typeof commissionSchema>;

// Fails at start-up with a clear message if the config file is wrong.
export const COMMISSION: CommissionConfig = (() => {
  const parsed = commissionSchema.safeParse(commissionFile);
  if (!parsed.success) {
    throw new Error(`[referrals] config/referral-commission.json is invalid: ${parsed.error.message}`);
  }
  if (!parsed.data.confirmed) {
    console.warn(
      `[referrals] Commission rate ${parsed.data.ratePerApplicant} ${parsed.data.currency} is not confirmed by Oriyon yet; it is shown as provisional.`
    );
  }
  return parsed.data;
})();

export function publicCommission() {
  return {
    confirmed: COMMISSION.confirmed,
    currency: COMMISSION.currency,
    ratePerApplicant: COMMISSION.ratePerApplicant,
    qualifyingStatuses: COMMISSION.qualifyingStatuses,
  };
}

export interface CodeStats {
  code: string;
  opens: number;
  uniqueVisitors: number;
  total: number; // applications
  byStatus: Record<string, number>;
  qualifying: number;
  commissionAmount: number;
}

// from / to are YYYY-MM-DD (to inclusive), or null for no limit. Applications
// are counted by submission date, opens by the date the link was opened.
// codes = null means every code.
export async function referralStats(opts: {
  from: string | null;
  to: string | null;
  codes: string[] | null;
}): Promise<CodeStats[]> {
  const { from, to, codes } = opts;
  if (codes && codes.length === 0) return [];

  const appConditions = [eq(applications.isDeleted, false), sql`${applications.referralCode} IS NOT NULL`];
  if (from) appConditions.push(sql`${applications.submittedAt} >= ${from}::date`);
  if (to) appConditions.push(sql`${applications.submittedAt} < (${to}::date + INTERVAL '1 day')`);
  if (codes) appConditions.push(inArray(applications.referralCode, codes));

  const clickConditions = [];
  if (from) clickConditions.push(sql`${referralClicks.createdAt} >= ${from}::date`);
  if (to) clickConditions.push(sql`${referralClicks.createdAt} < (${to}::date + INTERVAL '1 day')`);
  if (codes) clickConditions.push(inArray(referralClicks.code, codes));

  const [appRows, clickRows] = await Promise.all([
    db
      .select({ code: applications.referralCode, status: applications.status, count: count() })
      .from(applications)
      .where(and(...appConditions))
      .groupBy(applications.referralCode, applications.status),
    db
      .select({
        code: referralClicks.code,
        opens: count(),
        uniqueVisitors: sql<number>`COUNT(DISTINCT ${referralClicks.visitorHash})`,
      })
      .from(referralClicks)
      .where(clickConditions.length ? and(...clickConditions) : undefined)
      .groupBy(referralClicks.code),
  ]);

  const byCode = new Map<string, CodeStats>();
  const entry = (code: string): CodeStats => {
    let e = byCode.get(code);
    if (!e) {
      e = { code, opens: 0, uniqueVisitors: 0, total: 0, byStatus: {}, qualifying: 0, commissionAmount: 0 };
      byCode.set(code, e);
    }
    return e;
  };

  for (const r of appRows) {
    if (!r.code) continue;
    const e = entry(r.code);
    const n = Number(r.count || 0);
    e.byStatus[r.status] = n;
    e.total += n;
    if ((COMMISSION.qualifyingStatuses as readonly string[]).includes(r.status)) e.qualifying += n;
  }
  for (const r of clickRows) {
    const e = entry(r.code);
    e.opens = Number(r.opens || 0);
    e.uniqueVisitors = Number(r.uniqueVisitors || 0);
  }
  for (const e of byCode.values()) e.commissionAmount = e.qualifying * COMMISSION.ratePerApplicant;

  return [...byCode.values()].sort(
    (a, b) => b.total - a.total || b.opens - a.opens || a.code.localeCompare(b.code)
  );
}
