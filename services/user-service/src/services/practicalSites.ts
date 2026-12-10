// src/services/practicalSites.ts
//
// Physical training locations and their practical groups, from
// config/practical-sites.json. Each group belongs to one location
// (groups.site_id) and is named "<location> – Group <code>", e.g.
// "NAPRI Shika – Group AE". Trainees are only placed in groups at their own
// location (users.physical_site_id).

import { z } from "zod";
import configFile from "../config/practical-sites.json";
import { groupCodeAt, groupCodeIndex } from "./groupAllocation";

const MAX_GROUPS_PER_SITE = 26 * 27; // A … Z, AA … ZZ

const configSchema = z.object({
  version: z.string().min(1),
  sites: z
    .array(
      z.object({
        id: z.string().min(1).regex(/^[a-z0-9-]+$/, "site id must be lowercase letters, digits and dashes"),
        name: z.string().min(1),
        groupCount: z.number().int().min(0).max(MAX_GROUPS_PER_SITE),
      }),
    )
    .min(1)
    .refine((s) => new Set(s.map((x) => x.id)).size === s.length, "site ids must be unique"),
});

export const PRACTICAL_SITES = (() => {
  const parsed = configSchema.safeParse(configFile);
  if (!parsed.success) throw new Error(`[user-service] config/practical-sites.json is invalid: ${parsed.error.message}`);
  return parsed.data.sites;
})();

export type PracticalSite = (typeof PRACTICAL_SITES)[number];

const byId = new Map(PRACTICAL_SITES.map((s) => [s.id, s]));

// Site ids are compared trimmed and lowercased, the same way the user filters do.
export const normaliseSiteId = (id?: string | null) => (id || "").trim().toLowerCase();

export function siteById(id?: string | null): PracticalSite | null {
  return byId.get(normaliseSiteId(id)) || null;
}

export const isKnownSiteId = (id?: string | null) => !!siteById(id);

// "NAPRI Shika – Group AE"
export const siteGroupName = (site: PracticalSite, code: string) => `${site.name} – Group ${code}`;

// The configured group codes for a site, in order: A, B, … then AA, AB, …
export const siteGroupCodes = (site: PracticalSite) =>
  Array.from({ length: site.groupCount }, (_, i) => groupCodeAt(i));

// True when `code` is one of the site's configured groups (e.g. "F" is not
// one of LAUTECH Ogbomoso's 5 groups).
export function isConfiguredCode(site: PracticalSite, code: string): boolean {
  const idx = groupCodeIndex(code);
  return idx >= 0 && idx < site.groupCount;
}
