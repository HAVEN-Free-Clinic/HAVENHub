/**
 * The one-year director term: when a director's appointment began, and whether
 * it is up by the start of a given term.
 *
 * In platform because two modules ask the same question and must not disagree:
 * recruitment (is Renew offered on the application?) and volunteers (does this
 * director carry into next term without applying?). A director the portal
 * refuses to let renew is exactly one the transition report must keep.
 */

import { prisma } from "@/platform/db";

/** A director appointment runs one year from the start of the term they began in. */
const DIRECTOR_TERM_YEARS = 1;
/**
 * Term start dates drift by a few weeks from one year to the next (Spring 2026
 * might start Jan 12 and Spring 2027 Jan 11), so "a year later" is measured
 * with this much give. Well under any gap between consecutive terms, so it can
 * never pull a term forward by a whole term.
 */
const TERM_DATE_SLACK_DAYS = 45;

/**
 * Department codes that count as ONE directorship when dating a director's run.
 *
 * Moving between the arms of a single program is a redeployment within that
 * program, not the start of a new appointment, so the one-year clock keeps
 * running across the move. Without this, a director who moved arms in the
 * summer looked to the Hub like a first-year director and lost Renew: three of
 * the five Patient Navigation directors renewing for Spring 2027 were blocked
 * that way, one of them after two unbroken years in the program.
 *
 * Only run DATING is affected. renewableDepartments is still drawn from
 * currentDepartments, so pairing two codes can never let someone renew into a
 * department they do not currently hold -- it only stops an internal move from
 * resetting the clock on the one they do.
 */
const RUN_CONTINUITY_GROUPS: readonly (readonly string[])[] = [
  ["PNLC", "PNTC"], // Patient Navigation: Longitudinal Care / Transfer of Care
];

/** The codes whose director terms count as the same run as `code`, itself included. */
export function runContinuityPeers(code: string): Set<string> {
  return new Set(RUN_CONTINUITY_GROUPS.find((g) => g.includes(code)) ?? [code]);
}

function addYears(d: Date, years: number): Date {
  const out = new Date(d);
  out.setUTCFullYear(out.getUTCFullYear() + years);
  return out;
}

/**
 * When a director's CURRENT, unbroken run in one department began, or null when
 * the Hub's records cannot say.
 *
 * Walks back from `fromTermId` through every term on file, newest first. A term
 * in which the person directed the department extends the run. A term in which
 * the Hub holds no director records at all says nothing either way (the Hub was
 * adopted recently, and not every past term was imported with its board), so it
 * is stepped over rather than read as a break. Only a term that HAS director
 * records without this person in this department ends the run.
 *
 * Reaching the oldest term on file without a break returns null: the run may
 * well have started before the Hub's records do, so its start is unknown. That
 * null is deliberate, and directorTermIsUp treats it as "up": missing history
 * must never take Renew away from someone it should be offered to.
 */
export function directorRunStart(input: {
  /** Every term on file, any order. */
  terms: { id: string; startDate: Date }[];
  /** Terms holding at least one DIRECTOR membership, anyone's, any department. */
  termsWithDirectorRecords: Set<string>;
  /** Terms where THIS person directed THIS department. */
  directedTermIds: Set<string>;
  /** The term the run is current in (the person's latest director term). */
  fromTermId: string;
}): Date | null {
  const ordered = [...input.terms].sort((a, b) => b.startDate.getTime() - a.startDate.getTime());
  const fromIndex = ordered.findIndex((t) => t.id === input.fromTermId);
  if (fromIndex === -1) return null;
  let start = ordered[fromIndex].startDate;
  for (const t of ordered.slice(fromIndex + 1)) {
    if (input.directedTermIds.has(t.id)) { start = t.startDate; continue; }
    if (!input.termsWithDirectorRecords.has(t.id)) continue;
    return start;
  }
  return null;
}

/**
 * Whether a director whose run began at `runStart` is due to renew for a cycle
 * whose term starts at `cycleTermStart`: true once a year has passed. Unknown
 * starts (null) count as due, for the reason given on directorRunStart.
 */
export function directorTermIsUp(runStart: Date | null, cycleTermStart: Date): boolean {
  if (!runStart) return true;
  return directorTermUpOn(runStart).getTime() <= cycleTermStart.getTime();
}

/** The earliest cycle-term start date at which the director's year counts as up. */
export function directorTermUpOn(runStart: Date): Date {
  return new Date(addYears(runStart, DIRECTOR_TERM_YEARS).getTime() - TERM_DATE_SLACK_DAYS * 86_400_000);
}

/** The date a run that began at `runStart` completes its year, for display. */
export function directorTermEndsOn(runStart: Date): Date {
  return addYears(runStart, DIRECTOR_TERM_YEARS);
}

export type DirectorHistory = {
  terms: { id: string; startDate: Date }[];
  termsWithDirectorRecords: Set<string>;
};

/** The clinic-wide half of directorRunStart's input, loaded once per request. */
export async function loadDirectorHistory(): Promise<DirectorHistory> {
  const [terms, directorTerms] = await Promise.all([
    prisma.term.findMany({ select: { id: true, startDate: true } }),
    prisma.termMembership.groupBy({ by: ["termId"], where: { kind: "DIRECTOR" } }),
  ]);
  return { terms, termsWithDirectorRecords: new Set(directorTerms.map((r) => r.termId)) };
}

/**
 * When one person's current run in one department began. `directorships` is every
 * ACTIVE DIRECTOR membership that person holds, any term. Reads the department's
 * continuity peers, not the code alone: a move between the arms of one program
 * (RUN_CONTINUITY_GROUPS) extends the run instead of restarting it.
 */
export function runStartInDepartment(
  history: DirectorHistory,
  directorships: { termId: string; department: { code: string } }[],
  code: string,
  fromTermId: string,
): Date | null {
  const peers = runContinuityPeers(code);
  return directorRunStart({
    ...history,
    directedTermIds: new Set(
      directorships.filter((m) => peers.has(m.department.code)).map((m) => m.termId),
    ),
    fromTermId,
  });
}
