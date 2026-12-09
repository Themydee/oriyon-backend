// src/utils/statusLog.ts
//
// application_status_log: one row per status change, insert-only (CLAUDE.md
// data rules). Written in the same transaction as the change wherever the
// change is a single update, so a change is never saved without its record.
//
//   action   created | status_change | reverted | deleted
//   source   submit | admin | rescue | auto_shortlist | system | cohort_release
//   actor    the signed-in user from the gateway headers; null for automatic changes

import { Request } from "express";
import { db } from "../index";
import { applicationStatusLog } from "../db/schema";

export type StatusLogAction = "created" | "status_change" | "reverted" | "deleted";
export type StatusLogSource = "submit" | "admin" | "rescue" | "auto_shortlist" | "system" | "cohort_release";

export interface StatusLogEntry {
  applicationId: string;
  fromStatus: string | null;
  toStatus: string | null;
  action: StatusLogAction;
  source: StatusLogSource;
  actorId?: string | null;
  actorEmail?: string | null;
  actorRole?: string | null;
  note?: string | null;
}

type Executor = Pick<typeof db, "insert">;

export function actorFrom(req: Request): { actorId: string | null; actorEmail: string | null; actorRole: string | null } {
  return {
    actorId: (req.headers["x-user-id"] as string | undefined) || null,
    actorEmail: (req.headers["x-user-email"] as string | undefined) || null,
    actorRole: (req.headers["x-user-role"] as string | undefined) || null,
  };
}

// Returns the new rows' ids in the same order as entries (the status SMS uses
// the id so a change is never texted twice).
export async function logStatusChanges(executor: Executor, entries: StatusLogEntry[]): Promise<string[]> {
  if (entries.length === 0) return [];
  const rows = await executor.insert(applicationStatusLog).values(
    entries.map((e) => ({
      applicationId: e.applicationId,
      fromStatus: e.fromStatus,
      toStatus: e.toStatus,
      action: e.action,
      source: e.source,
      actorId: e.actorId ?? null,
      actorEmail: e.actorEmail ?? null,
      actorRole: e.actorRole ?? null,
      note: e.note ? e.note.slice(0, 500) : null,
    }))
  ).returning({ id: applicationStatusLog.id });
  return rows.map((r) => r.id);
}

// For the few places where the change can't share a transaction (submit,
// revert after a failed event): the failure is logged loudly, never thrown.
export async function logStatusChangesSafely(entries: StatusLogEntry[]): Promise<void> {
  try {
    await logStatusChanges(db, entries);
  } catch (err) {
    console.error("[status-log] FAILED to record status change(s):", JSON.stringify(entries.map((e) => ({ id: e.applicationId, from: e.fromStatus, to: e.toStatus, action: e.action }))), err);
  }
}
