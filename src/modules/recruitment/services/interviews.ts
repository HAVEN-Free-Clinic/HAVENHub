import { cache } from "react";
import type { Interview, InterviewPanelist } from "@prisma/client";
import { prisma, isUniqueConstraintError } from "@/platform/db";
import { can } from "@/platform/rbac/engine";
import { queueEmail } from "@/platform/email/send";
import { recordAudit } from "@/platform/audit";
import { reviewScope, RecruitmentAuthError } from "./review";
import {
  assertMayActOnApplication,
  cycleReviewLock,
  isHiddenByLock,
  visibleApplicationWhere,
} from "./review-lock";
import { renderCycleEmail } from "../email/render";
import { directorDepartments } from "../engine/interview-mode";
import { renderEmail } from "@/platform/email/templates/renderEmail";
import { notify, type NotifyInput } from "@/platform/notifications/notify";
import { getSetting } from "@/platform/settings/service";
import { esc } from "@/platform/email/render/escape";
import { firstNameOf } from "@/platform/person-name";
import { getDisplayTimeZone } from "@/platform/dates/resolve";
import { formatDateTime } from "@/platform/dates";
import { applicantFirstName } from "@/platform/person-name";
import { PERSON_NAME_ORDER } from "@/platform/person-name";

export class InterviewError extends Error {
  constructor(message: string) { super(message); this.name = "InterviewError"; }
}

/** Interview management on one application: never in a cycle the actor applied
 *  in, never on their own application, and only for their departments. */
async function assertCanManage(
  departmentCode: string,
  actorId: string,
  app: { cycleId: string; applicantId: string },
): Promise<void> {
  await assertMayActOnApplication(app, actorId, "You can't manage your own interview.");
  const scope = await reviewScope(actorId);
  if (!(scope.all || scope.departmentCodes.includes(departmentCode))) {
    throw new RecruitmentAuthError("You can't manage interviews for that department.");
  }
}

export async function createInterview(applicationId: string, departmentCode: string, createdById: string): Promise<Interview> {
  const app = await prisma.application.findUnique({
    where: { id: applicationId },
    include: { cycle: true, directorDepartmentOffers: { select: { departmentCode: true, revokedAt: true } } },
  });
  if (!app) throw new InterviewError("Application not found.");
  // A DRAFT application is not a real submission, so it must not be
  // interviewed (and later accepted) (audit3 L1).
  if (app.status !== "SUBMITTED") throw new InterviewError("This application hasn't been submitted yet.");
  // Interviews are the DIRECTOR-track review path. Volunteer applications are
  // decided directly by the routed department (decideRoutedApplication) with no interview.
  if (app.cycle.track !== "DIRECTOR") throw new InterviewError("Interviews apply to director cycles.");
  if (!app.cycle.departments.includes(departmentCode)) throw new InterviewError("That department is not part of this cycle.");
  // Applied in this cycle: no interviews in it. With an exception, still not
  // their own (services/review-lock.ts).
  await assertMayActOnApplication(app, createdById, "You can't schedule your own interview.");
  const scope = await reviewScope(createdById);
  if (!(scope.all || scope.departmentCodes.includes(departmentCode))) {
    throw new RecruitmentAuthError("You can't manage interviews for that department.");
  }
  if (!scope.all && !directorDepartments(app).includes(departmentCode)) {
    throw new RecruitmentAuthError("This applicant did not rank that department.");
  }
  try {
    const interview = await prisma.interview.create({ data: { applicationId, departmentCode, createdById } });
    await recordAudit({ actorPersonId: createdById, action: "recruitment.interview_create", entityType: "Interview", entityId: interview.id, after: { applicationId, departmentCode } });
    return interview;
  } catch (err) {
    if (isUniqueConstraintError(err)) {
      throw new InterviewError("An interview already exists for that department.");
    }
    throw err;
  }
}

export async function updateInterview(
  interviewId: string,
  patch: { scheduledAt?: Date | null; zoomLink?: string | null; notes?: string | null; applicantNote?: string | null },
  actorId: string
): Promise<Interview> {
  const iv = await prisma.interview.findUnique({
    where: { id: interviewId },
    include: { application: { select: { cycleId: true, applicantId: true } } },
  });
  if (!iv) throw new InterviewError("Interview not found.");
  await assertCanManage(iv.departmentCode, actorId, iv.application);
  // A department that decided without an interview (decideWithoutInterview)
  // must not acquire one afterwards: a time on the row would put "Interview
  // scheduled" on the applicant's portal and unlock the invite email for an
  // interview the department chose not to extend.
  if (patch.scheduledAt != null && iv.scheduledAt == null && iv.decision !== "PENDING") {
    throw new InterviewError("This department already decided without an interview, so no interview time can be set.");
  }
  return prisma.interview.update({
    where: { id: interviewId },
    data: {
      scheduledAt: patch.scheduledAt === undefined ? undefined : patch.scheduledAt,
      zoomLink: patch.zoomLink === undefined ? undefined : patch.zoomLink,
      notes: patch.notes === undefined ? undefined : patch.notes,
      applicantNote: patch.applicantNote === undefined ? undefined : patch.applicantNote,
    },
  });
}

/**
 * Build the notification a panelist receives when added to a panel by someone
 * else. It is their only inbound signal: the interview invite goes to the
 * applicant, not the panel, and a panelist who is not recruitment staff has no
 * recruitment hub tile or nav. The link points at their My interviews page.
 * Returns null when the panelist record can't be loaded. `iv` must include
 * application.applicant.
 */
async function buildPanelistAssignmentNotify(
  iv: { departmentCode: string; application: { applicant: { firstName: string; lastName: string } } },
  panelistId: string,
  actorId: string,
): Promise<NotifyInput | null> {
  const [panelist, dept, baseUrl] = await Promise.all([
    prisma.person.findUnique({
      where: { id: panelistId },
      select: { id: true, name: true, entraObjectId: true, contactEmail: true },
    }),
    prisma.department.findUnique({ where: { code: iv.departmentCode }, select: { name: true } }),
    getSetting<string>("app.baseUrl"),
  ]);
  if (!panelist) return null;

  const candidateName = `${iv.application.applicant.firstName} ${iv.application.applicant.lastName}`.trim();
  const departmentName = dept?.name ?? iv.departmentCode;
  const interviewsUrl = `${baseUrl}/recruitment/interviews`;
  const panelistFirstName = firstNameOf(panelist.name) || "there";

  const { subject, html } = await renderEmail("recruitment.interview_assignment", {
    panelistFirstName,
    candidateName,
    departmentName,
    interviewsUrl,
  });

  return {
    type: "recruitment.interview_assignment",
    person: { id: panelist.id, entraObjectId: panelist.entraObjectId, contactEmail: panelist.contactEmail },
    email: { subject, html },
    teams: {
      title: "New interview assignment",
      summary: `You're on the interview panel for ${candidateName} (${departmentName} director interview).`,
      link: interviewsUrl,
    },
    triggeredById: actorId,
  };
}

export async function addPanelist(interviewId: string, personId: string, isLead: boolean, actorId: string): Promise<InterviewPanelist> {
  const iv = await prisma.interview.findUnique({
    where: { id: interviewId },
    include: { application: { include: { applicant: { select: { firstName: true, lastName: true, preferredFirstName: true } } } } },
  });
  if (!iv) throw new InterviewError("Interview not found.");
  await assertCanManage(iv.departmentCode, actorId, iv.application);
  // Whoever is added must be allowed to see this applicant too: nobody who
  // applied in the cycle sits on its panels unless they hold an exception, and
  // nobody ever sits on their own. The message does not say which, so it does
  // not tell the manager that the person applied.
  const panelistLock = await cycleReviewLock(iv.application.cycleId, personId);
  if (isHiddenByLock(iv.application, panelistLock)) {
    throw new InterviewError("That person can't sit on this interview's panel.");
  }

  let created: InterviewPanelist;
  try {
    created = await prisma.interviewPanelist.create({ data: { interviewId, personId, isLead } });
  } catch (err) {
    if (isUniqueConstraintError(err)) {
      throw new InterviewError("That person is already on the panel.");
    }
    throw err;
  }

  // Notify the panelist AFTER the panel row commits. Skip self-adds: a manager
  // adding themselves already knows. Notifications are best-effort side effects,
  // so they run post-commit on the global client, the pattern every other notify
  // caller uses. This keeps notify()'s Microsoft Graph identity lookup out of the
  // panel-row transaction, where a slow, un-timed lookup could exceed Prisma's
  // interactive-transaction timeout and roll back an otherwise-valid panelist add
  // (audit M11); it also means a rejected duplicate never enqueues a stray
  // notification. All data the notify needs (iv, personId, actorId) is available
  // here, and buildPanelistAssignmentNotify re-reads the person fresh.
  if (personId !== actorId) {
    const assignment = await buildPanelistAssignmentNotify(iv, personId, actorId);
    if (assignment) await notify(prisma, assignment);
  }

  return created;
}

/**
 * Active people who may be added to an interview's panel, by name. Excludes
 * anyone already on the panel so the picker never offers a duplicate (which the
 * unique constraint would reject anyway). Powers the panelist search dropdown.
 */
export async function listPanelistCandidates(interviewId: string): Promise<{ id: string; name: string }[]> {
  const existing = await prisma.interviewPanelist.findMany({ where: { interviewId }, select: { personId: true } });
  const exclude = existing.map((p) => p.personId);
  return prisma.person.findMany({
    where: { status: "ACTIVE", ...(exclude.length ? { id: { notIn: exclude } } : {}) },
    select: { id: true, name: true },
    orderBy: PERSON_NAME_ORDER,
  });
}

export async function removePanelist(panelistId: string, actorId: string): Promise<void> {
  const p = await prisma.interviewPanelist.findUnique({
    where: { id: panelistId },
    include: { interview: { include: { application: { select: { cycleId: true, applicantId: true } } } } },
  });
  if (!p) throw new InterviewError("Panelist not found.");
  await assertCanManage(p.interview.departmentCode, actorId, p.interview.application);
  await prisma.interviewPanelist.delete({ where: { id: panelistId } });
}

export async function sendInterviewInvite(interviewId: string, actorId: string): Promise<void> {
  const iv = await prisma.interview.findUnique({ where: { id: interviewId }, include: { application: { include: { applicant: true, cycle: { select: { id: true } } } } } });
  if (!iv) throw new InterviewError("Interview not found.");
  await assertCanManage(iv.departmentCode, actorId, iv.application);
  if (!iv.scheduledAt) throw new InterviewError("Set an interview time first.");
  const dept = await prisma.department.findUnique({ where: { code: iv.departmentCode }, select: { name: true } });
  const applicant = iv.application.applicant;
  const zone = await getDisplayTimeZone();
  const interviewTime = formatDateTime(iv.scheduledAt, zone, { dateStyle: "full", timeStyle: "short" });
  const joinLink = iv.zoomLink ? `<a href="${esc(iv.zoomLink)}">${esc(iv.zoomLink)}</a>` : "link to follow";
  const email = await renderCycleEmail(iv.application.cycle.id, "recruitment.interview_invite", {
    firstName: applicantFirstName(applicant) || "there",
    departmentName: dept?.name ?? iv.departmentCode,
    interviewTime,
    joinLink,
    applicantNote: iv.applicantNote ?? "",
  });
  await prisma.$transaction(async (tx) => {
    await queueEmail(tx, { to: applicant.email, subject: email.subject, html: email.html, template: "recruitment.interview_invite" });
    await tx.interview.update({ where: { id: interviewId }, data: { invitedAt: new Date() } });
  });
  await recordAudit({ actorPersonId: actorId, action: "recruitment.interview_invite", entityType: "Interview", entityId: interviewId });
}

export async function listInterviewsForReview(cycleId: string, viewerId: string) {
  const [scope, managesCycles, lock] = await Promise.all([
    reviewScope(viewerId),
    can(viewerId, "recruitment.manage_cycles"),
    cycleReviewLock(cycleId, viewerId),
  ]);
  // Applied in this cycle: none of its interviews (services/review-lock.ts).
  if (lock.state === "locked") return [];
  const seeAll = scope.all || managesCycles;
  const interviews = await prisma.interview.findMany({
    where: {
      application: {
        cycleId,
        ...(lock.ownApplicantIds.length ? { applicantId: { notIn: lock.ownApplicantIds } } : {}),
      },
    },
    include: {
      application: { include: { applicant: { select: { firstName: true, lastName: true, email: true } } } },
      panelists: true,
      evaluations: true,
    },
    orderBy: { createdAt: "desc" },
  });
  if (seeAll) return interviews;
  const mine = new Set(scope.departmentCodes);
  return interviews.filter((i) => mine.has(i.departmentCode));
}

/** Interviews where this person sits on the panel.
 *  A withdrawn applicant's interview is deliberately still returned: silently
 *  dropping the row is how a panelist dials into a call that was cancelled. The
 *  status rides along so the page can mark it and free the slot. */
export async function myAssignedInterviews(personId: string) {
  // A panel seat in a cycle the person has since applied in (or on their own
  // application) does not survive the review lock: it is dropped from the list
  // like everything else in that cycle.
  const visible = await visibleApplicationWhere(personId);
  return prisma.interview.findMany({
    where: { panelists: { some: { personId } }, application: visible },
    include: {
      application: { include: { applicant: { select: { firstName: true, lastName: true } }, cycle: { select: { id: true, title: true } } } },
      evaluations: { where: { evaluatorId: personId } },
    },
    orderBy: { scheduledAt: "asc" },
  });
}

/** True when the person sits on any interview panel. Drives the panelist-only
 *  "My interviews" nav tab and home quick action, which must appear even for
 *  panelists who are not recruitment staff (they hold no recruitment.access). */
export const isInterviewPanelist = cache(async function isInterviewPanelist(
  personId: string,
): Promise<boolean> {
  const count = await prisma.interviewPanelist.count({ where: { personId } });
  return count > 0;
});

/**
 * One interview for the interview page, as this viewer may see it. `locked`
 * when the viewer applied in its cycle (the page shows the locked notice), null
 * when it does not exist or is the viewer's own application, which stays hidden
 * even with an exception. Role checks are the page's; this only applies the
 * review lock, which outranks every role.
 */
export async function getInterview(
  interviewId: string,
  viewerId: string,
): Promise<{ locked: true } | { locked: false; interview: NonNullable<Awaited<ReturnType<typeof loadInterview>>> } | null> {
  const interview = await loadInterview(interviewId);
  if (!interview) return null;
  const lock = await cycleReviewLock(interview.application.cycleId, viewerId);
  if (lock.state === "locked") return { locked: true };
  if (isHiddenByLock(interview.application, lock)) return null;
  return { locked: false, interview };
}

async function loadInterview(interviewId: string) {
  return prisma.interview.findUnique({
    where: { id: interviewId },
    include: {
      // Acceptances ride along so the decision UI can warn when this department's
      // offer has already been emailed (an emailed acceptance blocks changing the
      // decision away from ACCEPT; see decideInterview / issue #77).
      application: { include: { applicant: true, cycle: true, acceptances: { select: { id: true, departmentCode: true, emailedAt: true } } } },
      panelists: { include: { person: { select: { id: true, name: true } } } },
      evaluations: { include: { evaluator: { select: { id: true, name: true } } }, orderBy: { createdAt: "asc" } },
    },
  });
}

export async function listApplicationInterviews(applicationId: string) {
  const rows = await prisma.interview.findMany({
    where: { applicationId },
    select: {
      id: true,
      departmentCode: true,
      decision: true,
      scheduledAt: true,
      invitedAt: true,
      decidedAt: true,
      _count: { select: { evaluations: true } },
    },
  });
  return rows.map(({ _count, ...iv }) => ({ ...iv, evaluationCount: _count.evaluations }));
}
