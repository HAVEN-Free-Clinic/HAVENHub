import { prisma } from "@/platform/db";
import { can } from "@/platform/rbac/engine";
import { recordAudit } from "@/platform/audit";
import { ACTIVE_DIRECTOR_OFFERS, rankedDirectorDepartments } from "../engine/interview-mode";
import { isOwnApplication } from "../engine/own-application";
import { RecruitmentAuthError } from "./errors";
import { reviewerIdentity } from "./own-application";
import { assertMayActOnApplication } from "./review-lock";

/**
 * Director-department offers: putting a director-track applicant in front of a
 * department they did not rank.
 *
 * A director cycle has no routing stage. The ranked list is what gives a
 * department access, so a candidate one department turns down could not be
 * considered by another that might fit without reapplying. A recruitment lead
 * (recruitment.review_all) closes that gap by offering the application to the
 * other department, with a reason. While the offer stands, that department's
 * directors see the applicant on their roster and can interview and decide
 * them like a ranked department (engine/interview-mode.ts directorDepartments).
 *
 * The applicant's departmentChoices are never touched: what they ranked stays
 * what they ranked.
 */

export class DirectorOfferError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "DirectorOfferError";
  }
}

const DIRECTOR_OFFER_PERMISSION = "recruitment.review_all";

const REASON_MAX = 500;

async function assertLead(actorId: string, verb: string): Promise<void> {
  if (!(await can(actorId, DIRECTOR_OFFER_PERMISSION))) {
    throw new RecruitmentAuthError(`Only a recruitment lead can ${verb} a department offer.`);
  }
}

/**
 * Offer a director-track application to a department the applicant did not
 * rank. Refuses a department outside the cycle, one they already ranked or are
 * renewing in, and one that already holds an offer. A revoked offer for the
 * same department is reused; the audit log keeps the history.
 */
export async function offerDirectorDepartment(
  actorId: string,
  input: { applicationId: string; departmentCode: string; reason: string; cycleId?: string },
): Promise<{ id: string }> {
  await assertLead(actorId, "make");
  const departmentCode = input.departmentCode.trim();
  const reason = input.reason.trim();
  const app = await prisma.application.findUnique({
    where: { id: input.applicationId },
    select: {
      id: true,
      cycleId: true,
      applicantId: true,
      status: true,
      departmentChoices: true,
      renewalDepartment: true,
      cycle: { select: { track: true, status: true, departments: true } },
      applicant: { select: { applicantPersonId: true, netId: true, emailLower: true } },
      directorDepartmentOffers: ACTIVE_DIRECTOR_OFFERS,
    },
  });
  if (!app || (input.cycleId && app.cycleId !== input.cycleId)) throw new DirectorOfferError("Application not found.");
  await assertMayActOnApplication(app, actorId);
  if (isOwnApplication(app.applicant, await reviewerIdentity(actorId))) {
    throw new RecruitmentAuthError("You can't offer your own application to a department.");
  }
  if (app.status !== "SUBMITTED") throw new DirectorOfferError("This application is no longer active.");
  if (app.cycle.track !== "DIRECTOR") throw new DirectorOfferError("Department offers apply to director cycles.");
  if (app.cycle.status !== "OPEN" && app.cycle.status !== "CLOSED") {
    throw new DirectorOfferError("Department offers can only be made on an open or closed cycle.");
  }
  if (!app.cycle.departments.includes(departmentCode)) {
    throw new DirectorOfferError("That department is not part of this cycle.");
  }
  if (rankedDirectorDepartments(app, app.cycle.departments).includes(departmentCode)) {
    throw new DirectorOfferError(`This applicant already ranked ${departmentCode}.`);
  }
  if (app.directorDepartmentOffers.some((o) => o.departmentCode === departmentCode)) {
    throw new DirectorOfferError(`This applicant is already offered to ${departmentCode}.`);
  }
  if (!reason) throw new DirectorOfferError(`Say why ${departmentCode} might fit. Its directors read it.`);
  if (reason.length > REASON_MAX) throw new DirectorOfferError(`Keep the reason under ${REASON_MAX} characters.`);

  const data = { reason, offeredById: actorId, offeredAt: new Date(), revokedAt: null, revokedById: null };
  const row = await prisma.directorDepartmentOffer.upsert({
    where: { applicationId_departmentCode: { applicationId: app.id, departmentCode } },
    update: data,
    create: { ...data, applicationId: app.id, departmentCode },
    select: { id: true },
  });
  await recordAudit({
    actorPersonId: actorId,
    action: "recruitment.director_offer_added",
    entityType: "DirectorDepartmentOffer",
    entityId: row.id,
    after: { applicationId: app.id, departmentCode, reason },
  });
  // Hold the department open. The offer exists because another department may
  // have turned the applicant down, and every reader that decides whether
  // someone is "not selected" (the rejection send, the bulk reject's skip, the
  // applicant portal) looks at Interview rows, not offers. An undecided,
  // unscheduled row is exactly what those readers already treat as a department
  // still deciding (see decideWithoutInterview), so without it the applicant
  // would read as rejected while the offered department is still considering
  // them. Directors schedule or decide from this row as usual.
  const placeholder = await prisma.interview.createMany({
    data: [{ applicationId: app.id, departmentCode, createdById: actorId }],
    skipDuplicates: true,
  });
  if (placeholder.count === 1) {
    const iv = await prisma.interview.findUniqueOrThrow({
      where: { applicationId_departmentCode: { applicationId: app.id, departmentCode } },
      select: { id: true },
    });
    await recordAudit({
      actorPersonId: actorId,
      action: "recruitment.interview_create",
      entityType: "Interview",
      entityId: iv.id,
      after: { applicationId: app.id, departmentCode, fromDirectorOffer: true },
    });
  }
  return row;
}

/**
 * Withdraw an offer before the department has acted on it. Once the department
 * holds an interview or a decision for the applicant, revoking would take the
 * application away from directors in the middle of their work, so it is
 * refused.
 */
export async function revokeDirectorDepartmentOffer(
  actorId: string,
  offerId: string,
  opts: { applicationId?: string } = {},
): Promise<{ departmentCode: string }> {
  await assertLead(actorId, "revoke");
  const offer = await prisma.directorDepartmentOffer.findUnique({
    where: { id: offerId },
    select: {
      id: true,
      applicationId: true,
      departmentCode: true,
      application: { select: { cycleId: true, applicantId: true } },
    },
  });
  if (!offer || (opts.applicationId && offer.applicationId !== opts.applicationId)) {
    throw new DirectorOfferError("That offer no longer exists.");
  }
  await assertMayActOnApplication(offer.application, actorId);
  const interview = await prisma.interview.findUnique({
    where: { applicationId_departmentCode: { applicationId: offer.applicationId, departmentCode: offer.departmentCode } },
    select: {
      id: true,
      decision: true,
      scheduledAt: true,
      invitedAt: true,
      notes: true,
      _count: { select: { evaluations: true, panelists: true } },
    },
  });
  // The placeholder the offer created does not count as the department acting.
  // Anything beyond it does: a decision, a time, an invite, notes, a panel or an
  // evaluation.
  const untouched =
    !interview ||
    (interview.decision === "PENDING" &&
      interview.scheduledAt === null &&
      interview.invitedAt === null &&
      !interview.notes &&
      interview._count.evaluations === 0 &&
      interview._count.panelists === 0);
  if (!untouched) {
    throw new DirectorOfferError(`${offer.departmentCode} already has an interview or a decision for this applicant, so the offer stays.`);
  }
  const claimed = await prisma.directorDepartmentOffer.updateMany({
    where: { id: offer.id, revokedAt: null },
    data: { revokedAt: new Date(), revokedById: actorId },
  });
  if (claimed.count === 0) throw new DirectorOfferError("That offer was already revoked.");
  // Remove the placeholder, guarded so a row the department has since started
  // using survives.
  if (interview) {
    await prisma.interview.deleteMany({
      where: {
        id: interview.id,
        decision: "PENDING",
        scheduledAt: null,
        invitedAt: null,
        notes: null,
        evaluations: { none: {} },
        panelists: { none: {} },
      },
    });
  }
  await recordAudit({
    actorPersonId: actorId,
    action: "recruitment.director_offer_revoked",
    entityType: "DirectorDepartmentOffer",
    entityId: offer.id,
    before: { applicationId: offer.applicationId, departmentCode: offer.departmentCode },
  });
  return { departmentCode: offer.departmentCode };
}
