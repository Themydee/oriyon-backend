// src/utils/verificationSites.ts
//
// Which training sites a verifier may set on an application, and while the
// application is in which statuses (config/verification-sites.json). Read
// once at start-up; a bad file stops the service rather than letting any
// site id through.

import { z } from "zod";
import configFile from "../config/verification-sites.json";

const STATUS = z.enum(["pending", "shortlisted", "approved", "rejection_review", "rejected", "archived"]);

const configSchema = z.object({
  version: z.string().min(1),
  siteIds: z.array(z.string().regex(/^[a-z0-9-]{1,100}$/)).min(1),
  editableStatuses: z.array(STATUS).min(1),
  maxNoteLength: z.number().int().min(1).max(2000),
});

export const SITES = (() => {
  const parsed = configSchema.safeParse(configFile);
  if (!parsed.success) throw new Error(`[verification] config/verification-sites.json is invalid: ${parsed.error.message}`);
  return parsed.data;
})();

export function siteEditable(status: string | null | undefined): boolean {
  return !!status && (SITES.editableStatuses as string[]).includes(status);
}

export type SiteChangeBody = { siteId: string; expectedSiteId: string | null; note: string | null };

// Body of PUT /verification/applications/:id/training-site.
// expectedSiteId is the site the page showed (null = none), so a change made
// by someone else in the meantime is caught instead of overwritten.
export function validateSiteChange(body: unknown): { ok: true; value: SiteChangeBody } | { ok: false; error: string } {
  const b = (body ?? {}) as Record<string, unknown>;
  const siteId = typeof b.siteId === "string" ? b.siteId.trim() : "";
  if (!SITES.siteIds.includes(siteId)) {
    return { ok: false, error: "Choose one of the training sites in the list." };
  }
  if (!("expectedSiteId" in b) || (b.expectedSiteId !== null && typeof b.expectedSiteId !== "string")) {
    return { ok: false, error: "expectedSiteId is required (the site shown on the page, or null)." };
  }
  const expected = typeof b.expectedSiteId === "string" ? b.expectedSiteId.trim() || null : null;
  let note: string | null = null;
  if (b.note != null) {
    if (typeof b.note !== "string") return { ok: false, error: "note must be text." };
    note = b.note.trim() || null;
    if (note && note.length > SITES.maxNoteLength) {
      return { ok: false, error: `Keep the note under ${SITES.maxNoteLength} characters.` };
    }
  }
  return { ok: true, value: { siteId, expectedSiteId: expected, note } };
}
