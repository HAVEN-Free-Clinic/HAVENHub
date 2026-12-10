import type { Decision } from "./decision-summary";

/**
 * Director-track departments can decide an applicant two ways: hold an
 * interview and decide it, or decide without extending one. Both land on the
 * same Interview row, so acceptances, release, the decision emails, the
 * waitlist, and conflict checks all read one place. What tells them apart is
 * derived, not stored:
 *
 * - no interview time was ever set (scheduledAt is null), and
 * - no panelist has evaluated.
 *
 * decideWithoutInterview refuses a row that already has a time, an invite, or
 * an evaluation, and updateInterview refuses to put a time on a row decided
 * this way, so a decided row with neither is exactly one that skipped the
 * interview. A row with neither that is still PENDING is just an interview
 * nobody has scheduled yet.
 */
export function isDecidedWithoutInterview(iv: {
  decision: Decision;
  scheduledAt: Date | null;
  evaluationCount: number;
}): boolean {
  return iv.decision !== "PENDING" && iv.scheduledAt == null && iv.evaluationCount === 0;
}

/**
 * Is an interview under way for this row: a time set, an invite sent, or a
 * panelist's evaluation in? Once it is, the decision belongs on the interview
 * page with the panel's evaluations, not on the decide-without-interview form.
 */
export function isInterviewUnderWay(iv: {
  scheduledAt: Date | null;
  invitedAt: Date | null;
  evaluationCount: number;
}): boolean {
  return iv.scheduledAt != null || iv.invitedAt != null || iv.evaluationCount > 0;
}

/**
 * The departments a director-track applicant asked to be considered by: the
 * ones they ranked, plus the department a renewal is renewing in (submission
 * already folds that into departmentChoices, so this only guards older rows).
 * Limited to the cycle's departments, in ranked order, without repeats.
 */
export function rankedDirectorDepartments(
  app: { departmentChoices: string[]; renewalDepartment: string | null },
  cycleDepartments: string[],
): string[] {
  const ranked = [...app.departmentChoices, ...(app.renewalDepartment ? [app.renewalDepartment] : [])];
  return [...new Set(ranked)].filter((d) => cycleDepartments.includes(d));
}

/** A standing (unrevoked) DirectorDepartmentOffer, as directorDepartments reads it. */
export type DirectorOfferRef = { departmentCode: string };

/** The relation load that gives directorDepartments its offers: standing ones only. */
export const ACTIVE_DIRECTOR_OFFERS = { where: { revokedAt: null }, select: { departmentCode: true } };

/**
 * Every department that may review a director-track application: the ones it
 * ranked, the department a renewal is renewing in, and any department a
 * recruitment lead offered it to (services/director-offers.ts) that has not
 * been revoked (load them with ACTIVE_DIRECTOR_OFFERS). In that order, without
 * repeats.
 *
 * The one rule for "is this application in front of this department" on a
 * director cycle. The roster, the cycle list, the detail page, scheduling an
 * interview and deciding without one all read it, so they cannot disagree
 * about whether an offered applicant is a department's to see.
 *
 * Not limited to the cycle's departments: callers that act on one department
 * check that against the cycle themselves, and an offer is only ever made for
 * one of them.
 */
export function directorDepartments(app: {
  departmentChoices: string[];
  renewalDepartment: string | null;
  directorDepartmentOffers: DirectorOfferRef[];
}): string[] {
  return [
    ...new Set([
      ...app.departmentChoices,
      ...(app.renewalDepartment ? [app.renewalDepartment] : []),
      ...app.directorDepartmentOffers.map((o) => o.departmentCode),
    ]),
  ];
}
