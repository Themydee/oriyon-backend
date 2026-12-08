// ─────────────────────────────────────────────
// Which weeks and lessons belong to a cohort
//
// A cohort's curriculum is the weeks it owns (weeks.cohort_id — older
// cohorts such as Cohort 1) PLUS the published weeks of the curriculum
// revision attached to it (cohort_curriculum_bindings — newer cohorts such
// as Cohort 2, which own no weeks). When both have a Week N, the attached
// revision's week wins. This is the same selection GET /lms/weeks uses for
// trainees, so lesson set-up and completion checks match what they see.
// ─────────────────────────────────────────────
import { and, eq, inArray, or } from "drizzle-orm";
import { db } from "../index";
import { weeks, lessons } from "../db/schema";
import { resolveEffectiveRevisionForCohort } from "../routes/masterCurriculum";

type WeekRow = typeof weeks.$inferSelect;

// The published, non-archived weeks a trainee in this cohort sees, one per week number.
export async function getCohortWeeks(cohortId: string): Promise<{ weeks: WeekRow[]; revisionId: string | null }> {
  const { revision } = await resolveEffectiveRevisionForCohort(cohortId);
  const revisionId = revision?.id ?? null;
  const scope = revisionId
    ? or(eq(weeks.curriculumRevisionId, revisionId), eq(weeks.cohortId, cohortId))
    : eq(weeks.cohortId, cohortId);

  const rows = await db
    .select()
    .from(weeks)
    .where(and(scope, eq(weeks.isPublished, true), eq(weeks.isArchived, false)))
    .orderBy(weeks.weekNumber);

  const byNumber = new Map<number, WeekRow>();
  for (const w of rows) {
    const existing = byNumber.get(w.weekNumber);
    if (!existing || (revisionId && w.curriculumRevisionId === revisionId && existing.curriculumRevisionId !== revisionId)) {
      byNumber.set(w.weekNumber, w);
    }
  }
  return {
    weeks: Array.from(byNumber.values()).sort((a, b) => a.weekNumber - b.weekNumber),
    revisionId,
  };
}

// The published lessons of those weeks — what a new member's checklist is built from.
export async function getCohortLessons(
  cohortId: string
): Promise<Array<{ lessonId: string; weekId: string; curriculumRevisionId: string | null }>> {
  const { weeks: cohortWeeks } = await getCohortWeeks(cohortId);
  if (cohortWeeks.length === 0) return [];
  return db
    .select({ lessonId: lessons.id, weekId: lessons.weekId, curriculumRevisionId: weeks.curriculumRevisionId })
    .from(lessons)
    .innerJoin(weeks, eq(weeks.id, lessons.weekId))
    .where(
      and(
        inArray(lessons.weekId, cohortWeeks.map((w) => w.id)),
        eq(lessons.isPublished, true),
        eq(lessons.isArchived, false)
      )
    );
}

// Does this week belong to the cohort's curriculum (owned by the cohort, or
// part of its attached revision)? Used to check lesson completions.
export async function isWeekInCohortCurriculum(
  week: { cohortId: string | null; curriculumRevisionId: string | null },
  cohortId: string
): Promise<boolean> {
  if (week.cohortId && week.cohortId === cohortId) return true;
  if (!week.curriculumRevisionId) return false;
  const { revision } = await resolveEffectiveRevisionForCohort(cohortId);
  return Boolean(revision && revision.id === week.curriculumRevisionId);
}
