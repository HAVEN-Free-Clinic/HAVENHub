import { cache } from "react";
import type { Acceptance, Application, CycleStatus, Prisma } from "@prisma/client";
import { prisma } from "@/platform/db";
import { invitedEmailsFor } from "./invites";
import { reviewerIdentity } from "./own-application";
import { isOwnApplication } from "../engine/own-application";
import { ACTIVE_DIRECTOR_OFFERS, directorDepartments, type DirectorOfferRef } from "../engine/interview-mode";
import { can } from "@/platform/rbac/engine";
import { manageableDepartmentIds } from "@/platform/departments";
import { recordAudit } from "@/platform/audit";

import { RecruitmentAuthError, AcceptanceError } from "./errors";
import { cycleReviewLock, lockedCycleIds, isHiddenByLock, assertMayActOnApplicationId, type CycleReviewLock } from "./review-lock";

export { RecruitmentAuthError, AcceptanceError };

export type ReviewScope = { all: boolean; departmentCodes: string[] };

/** A reviewer's scope: SRR (review_all) sees everything; a director sees the
 *  departments they direct (active-term DIRECTOR memberships + one-hop delegation,
 *  via manageableDepartmentIds), mapped from ids to codes.
 *
 *  Memoized per request via React cache(), the same way getEffectivePermissions
 *  is (rbac/engine.ts). Its own `department.findMany` is the one part of this
 *  that no lower cache covers, and it is called repeatedly in a single render:
 *  the (app) layout reads it directly to decide the Recruitment module row AND
 *  again underneath canRecordAttendance for the Events nav gate, and the
 *  recruitment layout does exactly the same pair. Uncached, wiring the Events
 *  gate into the global nav would have added a query to every authenticated
 *  page. Scope changes still apply on the next request. */
export const reviewScope = cache(async (personId: string): Promise<ReviewScope> => {
  const all = await can(personId, "recruitment.review_all");
  const deptIds = await manageableDepartmentIds(personId);
  let departmentCodes: string[] = [];
  if (deptIds.length > 0) {
    const depts = await prisma.department.findMany({ where: { id: { in: deptIds } }, select: { code: true } });
    departmentCodes = depts.map((d) => d.code);
  }
  return { all, departmentCodes };
});

/** The minimal application shape needed to decide viewer access. */
export type ViewableApplication = {
  /** Which Applicant this is, so the review lock can keep a viewer away from
   *  their own application even when they hold an exception for the cycle. */
  applicantId: string;
  departmentChoices: string[];
  routedDepartmentCode: string | null;
  cycle: { track: string };
  /** An APPROVED dual appointment opens the application to that department's
   *  directors too. Optional so a caller holding a bare Application row still
   *  type-checks; such a caller simply does not grant that access. */
  dualAppointments?: { departmentCode: string; status: string }[];
  /** Director track: what directorDepartments reads besides the ranked list.
   *  A standing offer opens the application to a department the applicant did
   *  not rank. Optional for the same reason as dualAppointments above. */
  renewalDepartment?: string | null;
  directorDepartmentOffers?: DirectorOfferRef[];
};

/** May this viewer see one application's detail (and its uploaded files)?
 *  This is the single source of truth shared by the applicant detail page and
 *  the file-download route so the two can never drift. It encodes exactly the
 *  same track-aware model as listApplicantsForReview: SRR/review_all, cycle
 *  managers, and committee scorers see every application; a scope-director sees
 *  a VOLUNTEER application only when it was ROUTED to their department, and a
 *  DIRECTOR-track application when it RANKED their department or a recruitment
 *  lead offered it to them (directorDepartments; director-track cycles have no
 *  routing stage). Pass the viewer's already-resolved scope and
 *  permission flags so callers that need them for rendering don't re-query.
 *
 *  The review lock comes first and outranks every role: someone who applied in
 *  the application's cycle sees nothing in it, and with an exception still never
 *  sees their own (services/review-lock.ts). `lock` is required, and must be the
 *  lock for THIS application's cycle, so no caller can forget it. */
export function canViewApplication(
  app: ViewableApplication,
  ctx: { scope: ReviewScope; managesCycles: boolean; canScore: boolean; lock: CycleReviewLock },
): boolean {
  if (isHiddenByLock(app, ctx.lock)) return false;
  if (ctx.scope.all || ctx.managesCycles || ctx.canScore) return true;
  const mine = new Set(ctx.scope.departmentCodes);
  if (app.cycle.track === "VOLUNTEER") {
    if (app.routedDepartmentCode != null && mine.has(app.routedDepartmentCode)) return true;
    // Accepted into their department as a dual appointment: the volunteer is
    // theirs too. A PENDING request does not open the record; approval does.
    return (app.dualAppointments ?? []).some((d) => d.status === "APPROVED" && mine.has(d.departmentCode));
  }
  return directorDepartments({
    departmentChoices: app.departmentChoices,
    renewalDepartment: app.renewalDepartment ?? null,
    directorDepartmentOffers: app.directorDepartmentOffers ?? [],
  }).some((d) => mine.has(d));
}

/** `canViewApplication` for a caller that has not already resolved the viewer's
 *  scope and permission flags. Written for a server action that has just changed
 *  the very field access depends on and needs to know where to land the actor:
 *  `returnToRouting` clears `routedDepartmentCode`, which is exactly what grants
 *  a scope-director sight of a VOLUNTEER application, so the actor can succeed at
 *  an action and lose the page they ran it from. Resolves the identical triple
 *  the detail page resolves, so the two can never disagree about who may look. */
export async function canViewerOpenApplication(
  app: ViewableApplication & { cycleId: string },
  viewerId: string,
): Promise<boolean> {
  const [scope, managesCycles, canScore, lock] = await Promise.all([
    reviewScope(viewerId),
    can(viewerId, "recruitment.manage_cycles"),
    can(viewerId, "recruitment.score"),
    cycleReviewLock(app.cycleId, viewerId),
  ]);
  return canViewApplication(app, { scope, managesCycles, canScore, lock });
}

/** Repeat opens of one record by one person inside this window are one view. */
const VIEW_DEDUPE_MS = 10 * 60 * 1000;

/**
 * Audit that a staff member opened an applicant's record, or one of its files.
 *
 * Call only once canViewApplication has passed: this is a log of permitted
 * access, which is what an access log is read for. Before it existed, reading
 * an applicant's full application (identity, answers, uploaded resume) left no
 * trace at all; only revoking an acceptance was audited.
 *
 * Repeat opens by the same person within ten minutes count once, because the
 * detail page re-renders after every score, route and decision made on it, and
 * one sitting would otherwise log a dozen times. A file is its own entry, keyed
 * on the answer, since downloading a resume is a different act from reading the
 * page.
 */
export async function recordApplicationView(
  actorId: string,
  applicationId: string,
  file?: string,
): Promise<void> {
  await recordViewOnce({
    actorId,
    action: file ? "recruitment.application_file_view" : "recruitment.application_view",
    entityType: "Application",
    entityId: applicationId,
    file,
  });
}

/**
 * Audit that a staff member opened a cycle's speed-route board.
 *
 * The board is a list, not a record: every applicant still in play, with their
 * committee average, ranked departments and stage, and no answers. So it is one
 * entry for the cycle rather than one per row. Speed SCORING is per applicant,
 * because it loads each application's answers in turn; that goes through
 * recordApplicationView from the loader, like opening the full record.
 */
export async function recordSpeedRouteView(actorId: string, cycleId: string): Promise<void> {
  await recordViewOnce({
    actorId,
    action: "recruitment.speed_route_view",
    entityType: "RecruitmentCycle",
    entityId: cycleId,
  });
}

/** Write a view entry unless this person logged the same one inside the window. */
async function recordViewOnce(entry: {
  actorId: string;
  action: string;
  entityType: string;
  entityId: string;
  file?: string;
}): Promise<void> {
  const { actorId, action, entityType, entityId, file } = entry;
  const recent = await prisma.auditLog.findFirst({
    where: {
      action,
      actorPersonId: actorId,
      entityType,
      entityId,
      createdAt: { gte: new Date(Date.now() - VIEW_DEDUPE_MS) },
      ...(file ? { after: { path: ["file"], equals: file } } : {}),
    },
    select: { id: true },
  });
  if (recent) return;
  await recordAudit({
    actorPersonId: actorId,
    action,
    entityType,
    entityId,
    ...(file ? { after: { file } } : {}),
  });
}

export type ReviewApplication = Application & {
  applicant: {
    firstName: string;
    lastName: string;
    email: string;
    emailLower: string;
    netId: string | null;
    applicantPersonId: string | null;
  };
  /**
   * True when this applicant accepted an invite link for the cycle, i.e. they
   * were recruited selectively rather than applying through the open form. It
   * usually means the application arrived after the deadline, which changes how
   * a reviewer reads it, and is otherwise invisible on this screen.
   */
  invited: boolean;
  /**
   * True when this is the viewer's own application (a reviewer who also
   * applied). Its committeeScores come back EMPTY for them, so no score, count,
   * sort position, or scored-or-not stage reaches them through the roster.
   */
  isOwnApplication: boolean;
  acceptances: Acceptance[];
  dualAppointments: { departmentCode: string; status: string }[];
  directorDepartmentOffers: DirectorOfferRef[];
  committeeScores: { score: number; scorerId: string }[];
  interviews: { decision: "PENDING" | "ACCEPT" | "REJECT" | "WAITLIST" }[];
};

/** Applications a viewer may review for a cycle. SRR/review_all (and cycle
 *  managers, and committee scorers) see all; a director sees only applications
 *  intersecting their department codes. */
export async function listApplicantsForReview(cycleId: string, viewerId: string): Promise<ReviewApplication[]> {
  const [scope, managesCycles, canScore, me, lock] = await Promise.all([
    reviewScope(viewerId),
    can(viewerId, "recruitment.manage_cycles"),
    can(viewerId, "recruitment.score"),
    reviewerIdentity(viewerId),
    cycleReviewLock(cycleId, viewerId),
  ]);
  // Applied in this cycle: nobody in it, whatever their roles (review-lock.ts).
  if (lock.state === "locked") return [];
  const seeAll = scope.all || managesCycles || canScore;
  // One lookup for the whole cycle, not one per row: the marker is derived from
  // the invite claims rather than stored on Application, so it cannot drift when
  // an invite is withdrawn.
  const [rawApps, invitedEmails] = await Promise.all([
    prisma.application.findMany({
      // An excepted viewer's own application is left out entirely, not just
      // stripped of scores: the exception is for everyone else's.
      where: { cycleId, status: "SUBMITTED", ...(lock.ownApplicantIds.length ? { applicantId: { notIn: lock.ownApplicantIds } } : {}) },
      include: {
        applicant: { select: { firstName: true, lastName: true, email: true, emailLower: true, netId: true, applicantPersonId: true } },
        acceptances: true,
        dualAppointments: { select: { departmentCode: true, status: true } },
        directorDepartmentOffers: ACTIVE_DIRECTOR_OFFERS,
        committeeScores: { select: { score: true, scorerId: true } },
        interviews: { select: { decision: true } },
      },
      orderBy: [{ submittedAt: "desc" }, { createdAt: "desc" }],
    }),
    invitedEmailsFor(cycleId),
  ]);
  const apps: ReviewApplication[] = rawApps.map((a) => {
    // Stripped here rather than hidden in the page, so nothing downstream (the
    // score column, sorting by score, the Stage column) can leak it by accident.
    const own = isOwnApplication(a.applicant, me);
    return {
      ...a,
      invited: invitedEmails.has(a.applicant.email.trim().toLowerCase()),
      isOwnApplication: own,
      committeeScores: own ? [] : a.committeeScores,
    };
  });
  if (seeAll) return apps;
  const cycle = await prisma.recruitmentCycle.findUnique({ where: { id: cycleId }, select: { track: true } });
  // The same rule canViewApplication applies, so the list and the detail page
  // agree. Volunteer cycles: routed to one of theirs, or approved as one of
  // theirs. Director-track cycles have no routing stage, so directors see what
  // ranked their department or was offered to it.
  return apps.filter((a) => canViewApplication({ ...a, cycle: { track: cycle?.track ?? "DIRECTOR" } }, { scope, managesCycles: false, canScore: false, lock }));
}

/**
 * Submitted applications in a VOLUNTEER cycle that no department can see yet.
 *
 * listApplicantsForReview scopes a department reviewer to applications ROUTED to
 * one of their departments, and a new applicant submits with routedDepartmentCode
 * null unless they renewed or picked an auto-route department first. Every fresh
 * application is therefore invisible to every department reviewer until the
 * committee routes it -- correct, but indistinguishable from "nobody applied"
 * when the list renders empty. QA read exactly that and concluded a cycle had no
 * applicants while one sat unrouted.
 *
 * Returns 0 for a reviewer who already sees everything, since for them an empty
 * list genuinely means no submissions.
 */
export async function awaitingRoutingCount(cycleId: string, viewerId: string): Promise<number> {
  const [scope, managesCycles, canScore, cycle, lock] = await Promise.all([
    reviewScope(viewerId),
    can(viewerId, "recruitment.manage_cycles"),
    can(viewerId, "recruitment.score"),
    prisma.recruitmentCycle.findUnique({ where: { id: cycleId }, select: { track: true } }),
    cycleReviewLock(cycleId, viewerId),
  ]);
  // A count of a cycle's applicants is still its applicants.
  if (lock.state === "locked") return 0;
  if (scope.all || managesCycles || canScore) return 0;
  if (cycle?.track !== "VOLUNTEER") return 0;
  return prisma.application.count({
    where: {
      cycleId,
      status: "SUBMITTED",
      routedDepartmentCode: null,
      ...(lock.ownApplicantIds.length ? { applicantId: { notIn: lock.ownApplicantIds } } : {}),
    },
  });
}

export type WaitlistEntry = {
  applicationId: string;
  applicantName: string;
  applicantEmail: string;
  /** Volunteer track: the routed department (may be null in a malformed state).
   *  Director track: the waitlisted interview's department. */
  departmentCode: string | null;
  /** Set for a director-track (interview) waitlist; null for a volunteer-track
   *  (Application.decision) waitlist. Tells the promote action which decide
   *  function to call. */
  interviewId: string | null;
};

/** Applications/interviews left on WAITLIST for a cycle, one entry per waitlisted
 *  decision, scoped exactly like listApplicantsForReview. Volunteer-track waitlists
 *  live on Application.decision (departmentCode = routedDepartmentCode, no interview);
 *  director-track waitlists live on Interview.decision (one entry per waitlisted
 *  interview, carrying its department + id). SRR/review_all, cycle managers and
 *  committee scorers see all; a director sees only their departments' entries. */
export async function listWaitlisted(cycleId: string, viewerId: string): Promise<WaitlistEntry[]> {
  const [scope, managesCycles, canScore, lock] = await Promise.all([
    reviewScope(viewerId),
    can(viewerId, "recruitment.manage_cycles"),
    can(viewerId, "recruitment.score"),
    cycleReviewLock(cycleId, viewerId),
  ]);
  if (lock.state === "locked") return [];
  const seeAll = scope.all || managesCycles || canScore;
  const apps = await prisma.application.findMany({
    where: {
      cycleId,
      status: "SUBMITTED",
      ...(lock.ownApplicantIds.length ? { applicantId: { notIn: lock.ownApplicantIds } } : {}),
      OR: [{ decision: "WAITLIST" }, { interviews: { some: { decision: "WAITLIST" } } }],
    },
    include: {
      applicant: { select: { firstName: true, lastName: true, email: true } },
      interviews: { where: { decision: "WAITLIST" }, select: { id: true, departmentCode: true } },
    },
    orderBy: [{ submittedAt: "desc" }, { createdAt: "desc" }],
  });
  const entries: WaitlistEntry[] = [];
  for (const a of apps) {
    const base = {
      applicationId: a.id,
      applicantName: `${a.applicant.firstName} ${a.applicant.lastName}`,
      applicantEmail: a.applicant.email,
    };
    // Volunteer track: decided directly on the application (no interview).
    if (a.decision === "WAITLIST") {
      entries.push({ ...base, departmentCode: a.routedDepartmentCode, interviewId: null });
    }
    // Director track: one entry per waitlisted interview (already filtered above).
    for (const iv of a.interviews) {
      entries.push({ ...base, departmentCode: iv.departmentCode, interviewId: iv.id });
    }
  }
  if (seeAll) return entries;
  const mine = new Set(scope.departmentCodes);
  return entries.filter((e) => e.departmentCode != null && mine.has(e.departmentCode));
}

/** OPEN/CLOSED cycles a non-manager reviewer has something to review in,
 *  matching listApplicantsForReview's visibility semantics: SRR/review_all and
 *  cycle managers see every cycle with submitted applications; a committee
 *  scorer sees volunteer cycles with submitted applications; a scope-director
 *  sees volunteer cycles with an application ROUTED to their department, and
 *  director-track cycles with an application that RANKED their department or
 *  was offered to it (directorDepartments). */
export async function listReviewableCycles(
  personId: string,
  // `status` is the CycleStatus enum, not a bare string. It was typed loosely,
  // which is what let /recruitment render the raw constant ("OPEN") in a Badge
  // without anything objecting: a CycleStatus is exhaustively labelled by
  // CYCLE_STATUS_LABELS, a string is not.
  // isTest so the cycle list can label a test run for a reviewer too: a
  // director reviewing in a rehearsal should see that it is one.
): Promise<{ id: string; title: string; track: string; status: CycleStatus; isTest: boolean }[]> {
  const [scope, managesCycles, canScore, locked] = await Promise.all([
    reviewScope(personId),
    can(personId, "recruitment.manage_cycles"),
    can(personId, "recruitment.score"),
    lockedCycleIds(personId),
  ]);
  // A cycle the person applied in is never "something to review" for them, so
  // it is left out here. (The full cycle list staff see keeps it, labelled as
  // locked, and opening it shows the locked notice.)
  const activeStatus = { in: ["OPEN", "CLOSED"] as CycleStatus[] };
  const notLocked: Prisma.RecruitmentCycleWhereInput = locked.length ? { id: { notIn: locked } } : {};
  if (scope.all || managesCycles) {
    return prisma.recruitmentCycle.findMany({
      where: { ...notLocked, status: activeStatus, applications: { some: { status: "SUBMITTED" } } },
      orderBy: [{ status: "asc" }, { title: "asc" }],
      select: { id: true, title: true, track: true, status: true, isTest: true },
    });
  }
  const or: Prisma.RecruitmentCycleWhereInput[] = [];
  if (canScore) or.push({ applications: { some: { status: "SUBMITTED" } } }); // committee scores both tracks
  if (scope.departmentCodes.length) {
    or.push({ track: "VOLUNTEER", applications: { some: { status: "SUBMITTED", routedDepartmentCode: { in: scope.departmentCodes } } } });
    or.push({
      track: "VOLUNTEER",
      applications: {
        some: {
          status: "SUBMITTED",
          dualAppointments: { some: { status: "APPROVED", departmentCode: { in: scope.departmentCodes } } },
        },
      },
    });
    or.push({
      track: "DIRECTOR",
      applications: {
        some: {
          status: "SUBMITTED",
          OR: [
            { departmentChoices: { hasSome: scope.departmentCodes } },
            { renewalDepartment: { in: scope.departmentCodes } },
            { directorDepartmentOffers: { some: { revokedAt: null, departmentCode: { in: scope.departmentCodes } } } },
          ],
        },
      },
    });
  }
  if (or.length === 0) return [];
  return prisma.recruitmentCycle.findMany({
    where: { ...notLocked, status: activeStatus, OR: or },
    orderBy: [{ status: "asc" }, { title: "asc" }],
    select: { id: true, title: true, track: true, status: true, isTest: true },
  });
}

export async function listAcceptances(applicationId: string): Promise<Acceptance[]> {
  return prisma.acceptance.findMany({ where: { applicationId }, orderBy: { createdAt: "asc" } });
}

export async function revokeAcceptance(acceptanceId: string, actorId: string): Promise<void> {
  const acc = await prisma.acceptance.findUnique({
    where: { id: acceptanceId },
    include: { contract: { select: { id: true, status: true } } },
  });
  if (!acc) throw new AcceptanceError("Acceptance not found.");
  // OnboardingContract.acceptance is onDelete: Cascade, so deleting an acceptance
  // that already has a contract would silently destroy a submitted or promoted
  // onboarding record (signatures, DOB, HIPAA cert) and orphan its stored blob.
  // Tearing down the onboarding contract is the deliberate, separate teardown path
  // (mirrors the guard in interview-decisions.ts), so block the revoke here.
  if (acc.contract) {
    throw new AcceptanceError("This applicant has an onboarding contract. Withdraw it on the Onboarding page first, then revoke the acceptance.");
  }
  await assertMayActOnApplicationId(acc.applicationId, actorId);
  const scope = await reviewScope(actorId);
  const inScope = scope.all || scope.departmentCodes.includes(acc.departmentCode);
  if (!inScope) throw new RecruitmentAuthError("You can't revoke that acceptance.");
  if (acc.emailedAt && !scope.all) {
    throw new RecruitmentAuthError("This applicant was already notified; ask SRR to revoke.");
  }
  await prisma.$transaction(async (tx) => {
    await tx.acceptance.delete({ where: { id: acceptanceId } });
    // Revoking the acceptance a dual appointment minted undoes the appointment:
    // an APPROVED row with no acceptance behind it would still tell the conflict
    // guard that a second department is intended.
    await tx.dualAppointment.updateMany({
      where: { applicationId: acc.applicationId, departmentCode: acc.departmentCode, status: "APPROVED" },
      data: { status: "CANCELLED", decidedById: actorId, decidedAt: new Date(), decisionNote: "Acceptance revoked." },
    });
  });
  await recordAudit({ actorPersonId: actorId, action: "recruitment.revoke", entityType: "Acceptance", entityId: acceptanceId, before: { applicationId: acc.applicationId, departmentCode: acc.departmentCode } });
}
