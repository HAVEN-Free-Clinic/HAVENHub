import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { resetDb } from "@/platform/test/db";
import { prisma } from "@/platform/db";
import { RecruitmentAuthError, canViewerOpenApplication, listApplicantsForReview, listReviewableCycles } from "./review";
import { getApplication } from "./submissions";
import { InterviewError, createInterview } from "./interviews";
import { decideWithoutInterview } from "./interview-decisions";
import { releaseDecisions, sendRejections } from "./decisions";
import { DirectorOfferError, offerDirectorDepartment, revokeDirectorDepartmentOffer } from "./director-offers";

/**
 * A director-track applicant ranked SRHD only. A lead offers them to FIN, which
 * they did not rank, and FIN's director can then find, open, interview and
 * decide them, without the applicant's ranking changing.
 */
async function seed() {
  const term = await prisma.term.create({
    data: {
      code: "SP27", name: "Spring 2027", startDate: new Date(), endDate: new Date(Date.now() + 90 * 86_400_000),
      status: "ACTIVE", clinicDates: [],
    },
  });
  await prisma.department.create({ data: { code: "SRHD", name: "Student Health" } });
  const fin = await prisma.department.create({ data: { code: "FIN", name: "Finance" } });
  await prisma.department.create({ data: { code: "OTHR", name: "Not recruiting" } });
  const lead = await prisma.person.create({ data: { name: "Lee Lead", contactEmail: "lead@yale.edu", status: "ACTIVE" } });
  const role = await prisma.role.create({
    data: { name: "Recruitment Lead", grants: { create: [{ permission: "recruitment.review_all" }] } },
  });
  await prisma.roleAssignment.create({ data: { personId: lead.id, roleId: role.id } });
  const finDirector = await prisma.person.create({ data: { name: "Fran Finance", contactEmail: "fran@yale.edu", status: "ACTIVE" } });
  await prisma.termMembership.create({ data: { personId: finDirector.id, termId: term.id, departmentId: fin.id, kind: "DIRECTOR" } });
  const cycle = await prisma.recruitmentCycle.create({
    data: {
      track: "DIRECTOR", termId: term.id, title: "Directors Spring 2027", publicSlug: `d-${Math.random()}`,
      departments: ["SRHD", "FIN"], createdById: lead.id, status: "OPEN",
    },
  });
  const applicant = await prisma.applicant.create({
    data: { cycleId: cycle.id, firstName: "Ari", lastName: "Applicant", email: "ari@yale.edu", emailLower: "ari@yale.edu" },
  });
  const app = await prisma.application.create({
    data: {
      cycleId: cycle.id, applicantId: applicant.id, answers: {}, applicantType: "NEW",
      departmentChoices: ["SRHD"], submittedAt: new Date(),
    },
  });
  return { lead, finDirector, cycle, app };
}

const offer = (actorId: string, applicationId: string, departmentCode = "FIN", reason = "Strong budgeting background.") =>
  offerDirectorDepartment(actorId, { applicationId, departmentCode, reason });

async function finSees(s: Awaited<ReturnType<typeof seed>>) {
  const app = await getApplication(s.app.id);
  return {
    list: (await listApplicantsForReview(s.cycle.id, s.finDirector.id)).map((a) => a.id),
    cycles: (await listReviewableCycles(s.finDirector.id)).map((c) => c.id),
    detail: await canViewerOpenApplication(app!, s.finDirector.id),
  };
}

beforeEach(async () => {
  await resetDb();
});
afterEach(async () => {
  await resetDb();
});

describe("offering a director-track applicant to a department they did not rank", () => {
  it("gives that department the roster row, the cycle, the detail page, an interview and a decision", async () => {
    const s = await seed();
    expect(await finSees(s)).toEqual({ list: [], cycles: [], detail: false });
    await expect(createInterview(s.app.id, "FIN", s.finDirector.id)).rejects.toThrow(RecruitmentAuthError);
    await expect(decideWithoutInterview(s.app.id, "FIN", "REJECT", s.finDirector.id, null)).rejects.toThrow(InterviewError);

    const { id } = await offer(s.lead.id, s.app.id);

    expect(await finSees(s)).toEqual({ list: [s.app.id], cycles: [s.cycle.id], detail: true });
    // The offer opens a placeholder interview for FIN: undecided, unscheduled.
    const iv = await prisma.interview.findUniqueOrThrow({
      where: { applicationId_departmentCode: { applicationId: s.app.id, departmentCode: "FIN" } },
    });
    expect([iv.decision, iv.scheduledAt, iv.invitedAt]).toEqual(["PENDING", null, null]);
    // A second interview for FIN is refused; directors work from the placeholder.
    await expect(createInterview(s.app.id, "FIN", s.finDirector.id)).rejects.toThrow(InterviewError);
    const decided = await decideWithoutInterview(s.app.id, "FIN", "WAITLIST", s.finDirector.id, null);
    expect(decided.id).toBe(iv.id);

    const after = await prisma.application.findUniqueOrThrow({ where: { id: s.app.id } });
    expect(after.departmentChoices).toEqual(["SRHD"]);
    const audit = await prisma.auditLog.findFirst({ where: { action: "recruitment.director_offer_added", entityId: id } });
    expect(audit?.actorPersonId).toBe(s.lead.id);
    expect((await getApplication(s.app.id))!.directorDepartmentOffers).toMatchObject([
      { departmentCode: "FIN", reason: "Strong budgeting background.", offeredBy: { name: "Lee Lead" } },
    ]);
  });

  it("is for recruitment leads only", async () => {
    const s = await seed();
    await expect(offer(s.finDirector.id, s.app.id)).rejects.toThrow(RecruitmentAuthError);
    expect(await prisma.directorDepartmentOffer.count()).toBe(0);
  });

  it("refuses a department outside the cycle, one they ranked, a repeat, and a missing reason", async () => {
    const s = await seed();
    await expect(offer(s.lead.id, s.app.id, "OTHR")).rejects.toThrow("not part of this cycle");
    await expect(offer(s.lead.id, s.app.id, "SRHD")).rejects.toThrow("already ranked SRHD");
    await expect(offer(s.lead.id, s.app.id, "FIN", "   ")).rejects.toThrow(DirectorOfferError);
    await offer(s.lead.id, s.app.id);
    await expect(offer(s.lead.id, s.app.id)).rejects.toThrow("already offered to FIN");
  });

  it("refuses a volunteer cycle", async () => {
    const s = await seed();
    await prisma.recruitmentCycle.update({ where: { id: s.cycle.id }, data: { track: "VOLUNTEER" } });
    await expect(offer(s.lead.id, s.app.id)).rejects.toThrow("director cycles");
  });
});

describe("revoking an offer", () => {
  it("takes the access away again, and a second offer reuses the row", async () => {
    const s = await seed();
    const { id } = await offer(s.lead.id, s.app.id);
    await expect(revokeDirectorDepartmentOffer(s.finDirector.id, id)).rejects.toThrow(RecruitmentAuthError);
    await revokeDirectorDepartmentOffer(s.lead.id, id);

    expect(await finSees(s)).toEqual({ list: [], cycles: [], detail: false });
    // The placeholder interview goes with the offer.
    expect(await prisma.interview.count({ where: { applicationId: s.app.id, departmentCode: "FIN" } })).toBe(0);
    await expect(createInterview(s.app.id, "FIN", s.finDirector.id)).rejects.toThrow(RecruitmentAuthError);
    expect((await getApplication(s.app.id))!.directorDepartmentOffers).toEqual([]);

    const again = await offer(s.lead.id, s.app.id, "FIN", "Second look.");
    expect(again.id).toBe(id);
    expect((await finSees(s)).detail).toBe(true);
  });

  it("is refused once the department has acted on the applicant", async () => {
    const s = await seed();
    const { id } = await offer(s.lead.id, s.app.id);
    await prisma.interview.update({
      where: { applicationId_departmentCode: { applicationId: s.app.id, departmentCode: "FIN" } },
      data: { scheduledAt: new Date("2026-12-11T15:00:00Z") },
    });
    await expect(revokeDirectorDepartmentOffer(s.lead.id, id)).rejects.toThrow("the offer stays");
    expect((await finSees(s)).detail).toBe(true);
  });
});

describe("an applicant one department rejected, offered to another", () => {
  it("is not sent a rejection while the offered department is still deciding", async () => {
    const s = await seed();
    await decideWithoutInterview(s.app.id, "SRHD", "REJECT", s.lead.id, null);
    await offer(s.lead.id, s.app.id);
    await releaseDecisions(s.cycle.id, s.lead.id);

    expect((await sendRejections(s.cycle.id, s.lead.id)).sent).toBe(0);
    expect(await prisma.emailLog.count({ where: { template: "recruitment.rejection" } })).toBe(0);

    await decideWithoutInterview(s.app.id, "FIN", "REJECT", s.finDirector.id, null);
    expect((await sendRejections(s.cycle.id, s.lead.id)).sent).toBe(1);
  });
});
