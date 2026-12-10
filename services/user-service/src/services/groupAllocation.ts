// Practical-group allocation rules (EEWYLA).
//
// Each group has `traineeCapacity` regular places (default 50) and
// `proxyCapacity` flexible places (default 2). Regular places are limited per
// training track (TRACK_CAPS); proxy places take anyone, from any track, once
// the regular places or their track's limit are used up.
//
// This file is pure logic (no database) so the rules can be tested on their own.
// The frontend mirrors the constants in lib/groupConfig.ts — keep them in step.

export const DEFAULT_TRAINEE_CAPACITY = 50;
export const DEFAULT_PROXY_CAPACITY = 2;

export type TrackKey = "breeder" | "veterinary" | "extension" | "agronomist" | "carpenter" | "unassigned";
export type CappedTrack = Exclude<TrackKey, "unassigned">;
export type SlotType = "trainee" | "proxy";

// Most people of each track a group's regular places can hold (30 + 4×5 = 50).
export const TRACK_CAPS: Record<CappedTrack, number> = {
  breeder: 30,
  veterinary: 5,
  extension: 5,
  agronomist: 5,
  carpenter: 5,
};

export const TRACK_LABELS: Record<TrackKey, string> = {
  breeder: "Breeders (Livestock Producer)",
  veterinary: "Veterinary",
  extension: "Extension Officer",
  agronomist: "Agronomist",
  carpenter: "Specialist Carpenter",
  unassigned: "No track recorded",
};

// Maps the role text stored on a user (approved_role, as chosen on /apply) to a track.
export function trackFromRole(role?: string | null): TrackKey {
  const r = (role || "").toLowerCase();
  if (!r.trim()) return "unassigned";
  if (r.includes("producer") || r.includes("breed")) return "breeder";
  if (r.includes("vet")) return "veterinary"; // covers the "Vetinary" spelling on /apply
  if (r.includes("extension")) return "extension";
  if (r.includes("agronom")) return "agronomist";
  if (r.includes("carpent")) return "carpenter";
  return "unassigned";
}

export const GROUP_LETTERS = "ABCDEFGHIJKLMNOPQRSTUVWXYZ".split("");
export const PRACTICAL_DAYS = ["Monday", "Tuesday", "Wednesday", "Thursday", "Friday"];

export const groupNameForLetter = (letter: string) => `Group ${letter}`;

// Group codes run A … Z, then AA, AB … AZ, BA … (like spreadsheet columns).
// 0 → "A", 25 → "Z", 26 → "AA", 30 → "AE".
export function groupCodeAt(index: number): string {
  let n = index;
  let code = "";
  do {
    code = GROUP_LETTERS[n % 26] + code;
    n = Math.floor(n / 26) - 1;
  } while (n >= 0);
  return code;
}

// "A" → 0, "AE" → 30; anything else (empty, digits, 3+ letters) → -1.
export function groupCodeIndex(code: string): number {
  const c = (code || "").trim().toUpperCase();
  if (!/^[A-Z]{1,2}$/.test(c)) return -1;
  let n = 0;
  for (const ch of c) n = n * 26 + (ch.charCodeAt(0) - 64);
  return n - 1;
}

// The code at the end of a group name: "Group F" → "F",
// "NAPRI Shika – Group AE" → "AE"; no "Group <1–2 letters>" ending → null.
export function groupLetter(name: string): string | null {
  const m = /(?:^|\s)group\s+([a-z]{1,2})\s*$/i.exec(name || "");
  return m ? m[1].toUpperCase() : null;
}

// A=Mon … E=Fri, F=Mon, G=Tue … continuing through AA, AB … in the same cycle.
export function defaultPracticalDay(code: string): string {
  const idx = groupCodeIndex(code);
  return PRACTICAL_DAYS[(idx < 0 ? 0 : idx) % PRACTICAL_DAYS.length];
}

// ─────────────────────────────────────────────
// Seating model
// ─────────────────────────────────────────────

export interface SeatGroup {
  id: string;
  traineeCapacity: number;
  proxyCapacity: number;
  traineeByTrack: Record<TrackKey, number>;
  traineeTotal: number;
  proxyTotal: number;
}

export function newSeatGroup(id: string, traineeCapacity: number, proxyCapacity: number): SeatGroup {
  return {
    id,
    traineeCapacity,
    proxyCapacity,
    traineeByTrack: { breeder: 0, veterinary: 0, extension: 0, agronomist: 0, carpenter: 0, unassigned: 0 },
    traineeTotal: 0,
    proxyTotal: 0,
  };
}

export function hasTraineePlace(g: SeatGroup, track: TrackKey): boolean {
  if (g.traineeTotal >= g.traineeCapacity) return false;
  if (track !== "unassigned" && g.traineeByTrack[track] >= TRACK_CAPS[track]) return false;
  return true;
}

export const hasProxyPlace = (g: SeatGroup) => g.proxyTotal < g.proxyCapacity;

export function occupy(g: SeatGroup, track: TrackKey, slot: SlotType): void {
  if (slot === "trainee") {
    g.traineeByTrack[track] += 1;
    g.traineeTotal += 1;
  } else {
    g.proxyTotal += 1;
  }
}

export function release(g: SeatGroup, track: TrackKey, slot: SlotType): void {
  if (slot === "trainee") {
    g.traineeByTrack[track] = Math.max(0, g.traineeByTrack[track] - 1);
    g.traineeTotal = Math.max(0, g.traineeTotal - 1);
  } else {
    g.proxyTotal = Math.max(0, g.proxyTotal - 1);
  }
}

// Which place a person would get in this group: a regular place if their track
// still has room, otherwise a proxy place, otherwise none.
export function chooseSlot(g: SeatGroup, track: TrackKey, preferred?: SlotType): SlotType | null {
  if (preferred === "proxy") return hasProxyPlace(g) ? "proxy" : null;
  if (preferred === "trainee") return hasTraineePlace(g, track) ? "trainee" : null;
  if (hasTraineePlace(g, track)) return "trainee";
  if (hasProxyPlace(g)) return "proxy";
  return null;
}

export function noPlaceReason(g: SeatGroup, track: TrackKey): string {
  if (g.traineeTotal >= g.traineeCapacity) {
    return `This group's ${g.traineeCapacity} trainee places and ${g.proxyCapacity} proxy places are all taken.`;
  }
  return `This group already has ${TRACK_CAPS[track as CappedTrack]} ${TRACK_LABELS[track]} trainees and its ${g.proxyCapacity} proxy places are taken.`;
}

// ─────────────────────────────────────────────
// Bulk allocation
// ─────────────────────────────────────────────

export interface PersonToPlace {
  userId: string;
  track: TrackKey;
}

export interface Placement {
  userId: string;
  groupId: string;
  slotType: SlotType;
}

export interface Unplaced {
  userId: string;
  track: TrackKey;
  reason: string;
}

// Places people into the given groups (which may already hold members — their
// seats must be occupied on the SeatGroups before calling). Mutates the groups.
//
//  1. Regular places, track by track, each person into the group with the
//     fewest trainees that still has room for their track (keeps groups even).
//     People with no recorded track go last and only use leftover places.
//  2. Anyone left gets a proxy place, in the least-full group with one free.
//  3. Anyone still left is returned in `unplaced` with the reason.
export function allocate(groups: SeatGroup[], people: PersonToPlace[]): { placements: Placement[]; unplaced: Unplaced[] } {
  const placements: Placement[] = [];
  const leftover: PersonToPlace[] = [];

  const trackOrder: TrackKey[] = ["breeder", "veterinary", "extension", "agronomist", "carpenter", "unassigned"];
  const ordered = [...people].sort(
    (a, b) => trackOrder.indexOf(a.track) - trackOrder.indexOf(b.track) || a.userId.localeCompare(b.userId),
  );

  for (const p of ordered) {
    let best: SeatGroup | null = null;
    for (const g of groups) {
      if (!hasTraineePlace(g, p.track)) continue;
      if (!best || g.traineeTotal < best.traineeTotal) best = g;
    }
    if (best) {
      occupy(best, p.track, "trainee");
      placements.push({ userId: p.userId, groupId: best.id, slotType: "trainee" });
    } else {
      leftover.push(p);
    }
  }

  const unplaced: Unplaced[] = [];
  for (const p of leftover) {
    let best: SeatGroup | null = null;
    for (const g of groups) {
      if (!hasProxyPlace(g)) continue;
      if (!best || g.traineeTotal + g.proxyTotal < best.traineeTotal + best.proxyTotal) best = g;
    }
    if (best) {
      occupy(best, p.track, "proxy");
      placements.push({ userId: p.userId, groupId: best.id, slotType: "proxy" });
    } else {
      const trackFull = groups.every((g) => g.traineeTotal >= g.traineeCapacity);
      unplaced.push({
        userId: p.userId,
        track: p.track,
        reason: trackFull || p.track === "unassigned"
          ? "Every group's trainee and proxy places are full."
          : `All groups have reached the ${TRACK_LABELS[p.track]} limit (${TRACK_CAPS[p.track as CappedTrack]} per group) and every proxy place is taken.`,
      });
    }
  }

  return { placements, unplaced };
}
