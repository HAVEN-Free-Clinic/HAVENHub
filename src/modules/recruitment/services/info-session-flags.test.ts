import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { resetDb } from "@/platform/test/db";
import { prisma } from "@/platform/db";
import { AcceptanceError, RecruitmentAuthError } from "./review";
import { createInterview, updateInterview } from "./interviews";
import { decideWithoutInterview } from "./interview-decisions";
import { clearInfoSessionExcuse, excuseInfoSession, flaggedNoInfoSessionSummary, infoSessionStatuses, rejectFlaggedNoInfoSession } from "./info-session-flags";

const BEFORE = new Date("2026-10-05T12:00:00Z");
const AFTER = new Date("2026-10-20T12:00:00Z");

async function seed(opts: { sessions?: boolean } = {}) {
  const term = await prisma.term.create({ data: { code: "SP27", name: "Spring", startDate: new Date(), endDate: new Date(), status: "ACTIVE" } });
  await prisma.department.create({ data: { code: "EDUC", name: "Education" } });
  await prisma.department.create({ data: { code: "PEDS", name: "Pediatrics" } });
  const srr = await prisma.person.create({ data: { name: "SRR", status: "ACTIVE", netId: "srr1" } });
  const role = await prisma.role.create({ data: { name: "Rec Admin", grants: { create: [{ permission: "recruitment.review_all" }] } } });
  await prisma.roleAssignment.create({ data: { personId: srr.id, roleId: role.id } });
  const plain = await prisma.person.create({ data: { name: "Plain", status: "ACTIVE" } });
  const cycle = await prisma.recruitmentCycle.create({
    data: { track: "DIRECTOR", termId: term.id, title: "Directors", publicSlug: "d", departments: ["EDUC", "PEDS"], createdById: srr.id, status: "OPEN" },
  });
  let events: { id: string }[] = [];
  if (opts.sessions !== false) {
    events = [
      await prisma.attendanceEvent.create({
        data: { termId: term.id, cycleId: cycle.id, kind: "INFO_SESSION", title: "Info 1", startsAt: new Date("2026-10-01T22:00:00Z"), endsAt: new Date("2026-10-01T23:00:00Z") },
      }),
      // No end time: counts as an hour.
      await prisma.attendanceEvent.create({
        data: { termId: term.id, cycleId: cycle.id, kind: "INFO_SESSION", title: "Info 2", startsAt: new Date("2026-10-08T22:00:00Z") },
      }),
    ];
  }
  return { term, srr, plain, cycle, events };
}

async function mkApp(cycleId: string, name: string, opts: { personId?: string | null; type?: "NEW" | "RENEWAL"; status?: "SUBMITTED" | "WITHDRAWN"; choices?: string[] } = {}) {
  const applicant = await prisma.applicant.create({
    data: { cycleId, firstName: name, lastName: "X", email: `${name}@y.edu`, emailLower: `${name}@y.edu`, applicantPersonId: opts.personId ?? null },
  });
  return prisma.application.create({
    data: {
      cycleId,
      applicantId: applicant.id,
      answers: {},
      applicantType: opts.type ?? "NEW",
      renewalDepartment: opts.type === "RENEWAL" ? "EDUC" : null,
      departmentChoices: opts.choices ?? ["EDUC"],
      status: opts.status ?? "SUBMITTED",
      submittedAt: new Date(),
      withdrawnAt: opts.status === "WITHDRAWN" ? new Date() : null,
    },
    include: { applicant: true },
  });
}

beforeEach(async () => { await resetDb(); });
afterEach(async () => { await resetDb(); });

describe("infoSessionStatuses", () => {
  it("matches attendance by linked person and by walk-up email", async () => {
    const { cycle, events } = await seed();
    const member = await prisma.person.create({ data: { name: "Member", status: "ACTIVE" } });
    const byPerson = await mkApp(cycle.id, "linked", { personId: member.id });
    const byEmail = await mkApp(cycle.id, "walkup");
    const missed = await mkApp(cycle.id, "missed");
    await prisma.eventAttendance.create({ data: { eventId: events[0].id, personId: member.id, method: "STAFF" } });
    await prisma.eventAttendance.create({ data: { eventId: events[1].id, attendeeName: "W", attendeeEmail: "walkup@y.edu", method: "WALK_UP" } });

    const res = await infoSessionStatuses(cycle.id, [byPerson, byEmail, missed], AFTER);
    expect(res.phase).toBe("ENDED");
    expect(res.byApplicationId.get(byPerson.id)).toBe("ATTENDED");
    expect(res.byApplicationId.get(byEmail.id)).toBe("ATTENDED");
    expect(res.byApplicationId.get(missed.id)).toBe("FLAGGED");
  });

  it("reads 'not yet' before the last session has ended and flags after it, but never a renewal", async () => {
    const { cycle } = await seed();
    const fresh = await mkApp(cycle.id, "fresh");
    const renewal = await mkApp(cycle.id, "ren", { type: "RENEWAL" });
    const before = await infoSessionStatuses(cycle.id, [fresh, renewal], BEFORE);
    expect(before.byApplicationId.get(fresh.id)).toBe("NOT_YET");
    expect(before.byApplicationId.get(renewal.id)).toBe("EXEMPT");
    const after = await infoSessionStatuses(cycle.id, [fresh, renewal], AFTER);
    expect(after.byApplicationId.get(fresh.id)).toBe("FLAGGED");
    expect(after.byApplicationId.get(renewal.id)).toBe("EXEMPT");
  });

  it("flags nobody on a cycle with no info sessions", async () => {
    const { cycle } = await seed({ sessions: false });
    const app = await mkApp(cycle.id, "ada");
    const res = await infoSessionStatuses(cycle.id, [app], AFTER);
    expect(res.phase).toBe("NONE");
    expect(res.byApplicationId.size).toBe(0);
  });
});

describe("rejectFlaggedNoInfoSession", () => {
  it("rejects every ranked department without an interview, skipping accepted and withdrawn rows", async () => {
    const { srr, cycle, events } = await seed();
    const flagged = await mkApp(cycle.id, "flagged", { choices: ["EDUC", "PEDS"] });
    const attended = await mkApp(cycle.id, "attended");
    await prisma.eventAttendance.create({ data: { eventId: events[0].id, attendeeName: "A", attendeeEmail: "attended@y.edu", method: "WALK_UP" } });
    const accepted = await mkApp(cycle.id, "accepted", { choices: ["EDUC", "PEDS"] });
    await decideWithoutInterview(accepted.id, "PEDS", "ACCEPT", srr.id, null);
    await mkApp(cycle.id, "withdrawn", { status: "WITHDRAWN" });

    expect(await flaggedNoInfoSessionSummary(cycle.id, srr.id, AFTER)).toMatchObject({ phase: "ENDED", flagged: 2, rejectable: 1 });

    const res = await rejectFlaggedNoInfoSession(cycle.id, srr.id, { now: AFTER });
    expect(res.rejected).toBe(1);
    expect(res.skipped.map((s) => s.name).sort()).toEqual(["accepted X", "withdrawn X"]);

    const ivs = await prisma.interview.findMany({ where: { applicationId: flagged.id }, orderBy: { departmentCode: "asc" } });
    expect(ivs.map((i) => [i.departmentCode, i.decision, i.scheduledAt, i.invitedAt])).toEqual([
      ["EDUC", "REJECT", null, null],
      ["PEDS", "REJECT", null, null],
    ]);
    expect(await prisma.interview.count({ where: { applicationId: attended.id } })).toBe(0);
    // The accepted applicant's acceptance and EDUC are untouched.
    expect(await prisma.acceptance.count({ where: { applicationId: accepted.id } })).toBe(1);
    expect(await prisma.interview.count({ where: { applicationId: accepted.id, departmentCode: "EDUC" } })).toBe(0);
    // Confidential until Release: nothing was emailed.
    expect(await prisma.emailLog.count()).toBe(0);

    // Idempotent: the second press rejects nothing new.
    expect(await flaggedNoInfoSessionSummary(cycle.id, srr.id, AFTER)).toMatchObject({ rejectable: 0 });
    expect((await rejectFlaggedNoInfoSession(cycle.id, srr.id, { now: AFTER })).rejected).toBe(1);
  });

  it("leaves a department with an interview under way, or that already waitlisted, and reports it", async () => {
    const { srr, cycle } = await seed();
    const app = await mkApp(cycle.id, "busy", { choices: ["EDUC", "PEDS"] });
    const iv = await createInterview(app.id, "EDUC", srr.id);
    await updateInterview(iv.id, { scheduledAt: new Date("2026-12-04T15:00:00Z") }, srr.id);
    await decideWithoutInterview(app.id, "PEDS", "WAITLIST", srr.id, null);

    const res = await rejectFlaggedNoInfoSession(cycle.id, srr.id, { now: AFTER });
    expect(res.rejected).toBe(0);
    expect(res.skipped).toHaveLength(1);
    expect(res.skipped[0].reason).toMatch(/EDUC/);
    expect(res.skipped[0].reason).toMatch(/PEDS already decided/);
    const decisions = await prisma.interview.findMany({ where: { applicationId: app.id }, select: { departmentCode: true, decision: true }, orderBy: { departmentCode: "asc" } });
    expect(decisions).toEqual([{ departmentCode: "EDUC", decision: "PENDING" }, { departmentCode: "PEDS", decision: "WAITLIST" }]);
  });

  it("refuses before the last session ends, without review_all, and on a cycle with no sessions", async () => {
    const { srr, plain, cycle } = await seed();
    await mkApp(cycle.id, "ada");
    await expect(rejectFlaggedNoInfoSession(cycle.id, srr.id, { now: BEFORE })).rejects.toBeInstanceOf(AcceptanceError);
    await expect(rejectFlaggedNoInfoSession(cycle.id, plain.id, { now: AFTER })).rejects.toBeInstanceOf(RecruitmentAuthError);
    await prisma.attendanceEvent.deleteMany({});
    await expect(rejectFlaggedNoInfoSession(cycle.id, srr.id, { now: AFTER })).rejects.toBeInstanceOf(AcceptanceError);
    expect(await prisma.interview.count()).toBe(0);
  });

  it("refuses the summary and the bulk reject to a lead who applied in the cycle (review lock)", async () => {
    const { srr, cycle } = await seed();
    const role = await prisma.role.findFirstOrThrow({ where: { name: "Rec Admin" } });
    const lead2 = await prisma.person.create({ data: { name: "Lead Two", status: "ACTIVE" } });
    await prisma.roleAssignment.create({ data: { personId: lead2.id, roleId: role.id } });
    await mkApp(cycle.id, "lead2app", { personId: lead2.id });
    const other = await mkApp(cycle.id, "other");

    await expect(flaggedNoInfoSessionSummary(cycle.id, lead2.id, AFTER)).rejects.toBeInstanceOf(RecruitmentAuthError);
    await expect(rejectFlaggedNoInfoSession(cycle.id, lead2.id, { now: AFTER })).rejects.toBeInstanceOf(RecruitmentAuthError);
    expect(await prisma.interview.count()).toBe(0);

    // A lead with no application in the cycle still can, and rejects both.
    expect((await rejectFlaggedNoInfoSession(cycle.id, srr.id, { now: AFTER })).rejected).toBe(2);
    expect(await prisma.interview.count({ where: { applicationId: other.id } })).toBe(1);
  });

  it("can be narrowed with an extra filter", async () => {
    const { srr, cycle } = await seed();
    const keep = await mkApp(cycle.id, "keep");
    await mkApp(cycle.id, "other");
    const res = await rejectFlaggedNoInfoSession(cycle.id, srr.id, { now: AFTER, where: { id: { not: keep.id } } });
    expect(res.rejected).toBe(1);
    expect(await prisma.interview.count({ where: { applicationId: keep.id } })).toBe(0);
  });
});

describe("excuseInfoSession", () => {
  it("unflags the application, keeps the bulk reject off it, and can be cleared", async () => {
    const { srr, cycle } = await seed();
    const excused = await mkApp(cycle.id, "excused");
    const missed = await mkApp(cycle.id, "missed");

    await excuseInfoSession(excused.id, "  Department excused them from the session  ", srr.id);
    const row = await prisma.application.findUniqueOrThrow({ where: { id: excused.id }, include: { applicant: true } });
    expect(row.infoSessionExcuseReason).toBe("Department excused them from the session");
    expect(row.infoSessionExcusedById).toBe(srr.id);
    expect(row.infoSessionExcusedAt).not.toBeNull();

    const statuses = await infoSessionStatuses(cycle.id, [row, missed], AFTER);
    expect(statuses.byApplicationId.get(excused.id)).toBe("EXCUSED");
    expect(statuses.byApplicationId.get(missed.id)).toBe("FLAGGED");
    expect(await flaggedNoInfoSessionSummary(cycle.id, srr.id, AFTER)).toMatchObject({ flagged: 1, rejectable: 1 });

    const res = await rejectFlaggedNoInfoSession(cycle.id, srr.id, { now: AFTER });
    expect(res.rejected).toBe(1);
    expect(await prisma.interview.count({ where: { applicationId: excused.id } })).toBe(0);
    expect(await prisma.auditLog.count({ where: { action: "recruitment.info_session_excuse", entityId: excused.id } })).toBe(1);

    await clearInfoSessionExcuse(excused.id, srr.id);
    const cleared = await prisma.application.findUniqueOrThrow({ where: { id: excused.id }, include: { applicant: true } });
    expect([cleared.infoSessionExcusedAt, cleared.infoSessionExcuseReason, cleared.infoSessionExcusedById]).toEqual([null, null, null]);
    expect((await infoSessionStatuses(cycle.id, [cleared], AFTER)).byApplicationId.get(excused.id)).toBe("FLAGGED");
    expect(await prisma.auditLog.count({ where: { action: "recruitment.info_session_excuse_clear", entityId: excused.id } })).toBe(1);
    await expect(clearInfoSessionExcuse(excused.id, srr.id)).rejects.toBeInstanceOf(AcceptanceError);
  });

  it("is review_all only, needs a reason, and refuses the actor's own application", async () => {
    const { srr, plain, cycle } = await seed();
    const app = await mkApp(cycle.id, "ada");
    await expect(excuseInfoSession(app.id, "excused", plain.id)).rejects.toBeInstanceOf(RecruitmentAuthError);
    await expect(excuseInfoSession(app.id, "   ", srr.id)).rejects.toBeInstanceOf(AcceptanceError);
    await expect(excuseInfoSession(app.id, "x".repeat(501), srr.id)).rejects.toBeInstanceOf(AcceptanceError);
    await expect(clearInfoSessionExcuse(app.id, plain.id)).rejects.toBeInstanceOf(RecruitmentAuthError);

    const own = await mkApp(cycle.id, "self", { personId: srr.id });
    await expect(excuseInfoSession(own.id, "excused", srr.id)).rejects.toBeInstanceOf(RecruitmentAuthError);
    expect((await prisma.application.findUniqueOrThrow({ where: { id: app.id } })).infoSessionExcusedAt).toBeNull();
  });
});
