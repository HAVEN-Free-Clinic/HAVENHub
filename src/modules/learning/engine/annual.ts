/**
 * ANNUAL recurrence: a completion counts for 12 months from the day it
 * happened, per person. Pure, no DB, so every reader (getMyCourses,
 * loadClearanceMap, the completion dashboard, the player and the write path)
 * resolves the same rows to the same answer.
 *
 * Progress rows are keyed per (person, course, term). An ANNUAL course writes
 * through whichever row holds the person's current attempt (see
 * resolveProgressTermId), and once the last completion expires the next attempt
 * starts a new row in the active term. So a reader sees every row the person
 * ever had for the course, and has to pick the one that describes them now.
 */
import { deriveStatus } from "./status";

export const ANNUAL_VALID_MONTHS = 12;

export type ProgressFacts = { lessonStatus: string | null; completedAt: Date | null };

/** When a completion stops counting: the same calendar day, 12 months later. */
export function annualExpiresAt(completedAt: Date): Date {
  const d = new Date(completedAt.getTime());
  d.setUTCMonth(d.getUTCMonth() + ANNUAL_VALID_MONTHS);
  return d;
}

/**
 * Whether a completed row still counts at `now`. A completed row with no
 * completedAt (only possible for rows written before completion was stamped)
 * has no date to expire from, so it counts rather than blocking someone on a
 * missing timestamp.
 */
export function isAnnualCompletionCurrent(completedAt: Date | null, now: Date): boolean {
  if (completedAt == null) return true;
  return now.getTime() < annualExpiresAt(completedAt).getTime();
}

function isCompleted(row: ProgressFacts): boolean {
  return deriveStatus(row.lessonStatus).completed || row.completedAt != null;
}

/**
 * The row that describes the person now, or null when nothing does (never
 * started, or every completion has expired and no new attempt is open):
 *  1. a completion that still counts (the newest, if there are several);
 *  2. otherwise an attempt that is open (never completed);
 *  3. otherwise null: due again.
 */
export function currentAnnualRow<T extends ProgressFacts>(rows: T[], now: Date): T | null {
  const current = rows
    .filter((r) => isCompleted(r) && isAnnualCompletionCurrent(r.completedAt, now))
    .sort((a, b) => (b.completedAt?.getTime() ?? 0) - (a.completedAt?.getTime() ?? 0));
  if (current.length > 0) return current[0];
  const open = rows.find((r) => !isCompleted(r));
  return open ?? null;
}

/** COMPLETE, IN_PROGRESS or NOT_STARTED for an ANNUAL course at `now`. */
export function annualStatus(rows: ProgressFacts[], now: Date): "NOT_STARTED" | "IN_PROGRESS" | "COMPLETE" {
  const row = currentAnnualRow(rows, now);
  if (!row) return "NOT_STARTED";
  return isCompleted(row) ? "COMPLETE" : deriveStatus(row.lessonStatus).status;
}

/** True when a completed row has run past its 12 months at `now`. */
export function isExpiredAnnualCompletion(row: { completedAt: Date | null } | null, now: Date): boolean {
  return row?.completedAt != null && !isAnnualCompletionCurrent(row.completedAt, now);
}
