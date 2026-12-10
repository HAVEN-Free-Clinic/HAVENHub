import { afterEach, beforeEach, expect, it } from "vitest";
import { resetDb } from "@/platform/test/db";
import { prisma } from "@/platform/db";
import { directorCompletionCourses, getCourseCompletion, listCoursesForDashboard, resetCourseProgress } from "./dashboard";
import { LearningAuthError } from "./errors";

/**
 * directorsSeeCompletion: an active director of an assigned department sees a
 * course's completion list for their own department only, without
 * learning.view_progress. Plus the ANNUAL reading of that list.
 */

const MONTH = 30 * 24 * 60 * 60 * 1000;

async function seed(opts: { directorsSeeCompletion?: boolean; recurrence?: "ONCE" | "ANNUAL" } = {}) {
  const term = await prisma.term.create({
    data: { code: "SP27", name: "Current", status: "ACTIVE", startDate: new Date("2026-01-01"), endDate: new Date("2027-12-31") },
  });
  const srhd = await prisma.department.create({ data: { code: "SRHD", name: "SRHD" } });
  const pcar = await prisma.department.create({ data: { code: "PCAR", name: "PCAR" } });
  const member = async (name: string, departmentId: string, kind: "VOLUNTEER" | "DIRECTOR") => {
    const p = await prisma.person.create({ data: { name, status: "ACTIVE" } });
    await prisma.termMembership.create({ data: { personId: p.id, termId: term.id, departmentId, status: "ACTIVE", kind } });
    return p;
  };
  const srhdDirector = await member("Dana", srhd.id, "DIRECTOR");
  const srhdVolunteer = await member("Vic", srhd.id, "VOLUNTEER");
  const pcarDirector = await member("Pat", pcar.id, "DIRECTOR");
  const pcarVolunteer = await member("Quinn", pcar.id, "VOLUNTEER");
  // Assigned to both departments, so the per-department cut is what is tested.
  const course = await prisma.course.create({
    data: {
      title: "CLIA",
      scormEntryHref: "index.html",
      directorsSeeCompletion: opts.directorsSeeCompletion ?? true,
      recurrence: opts.recurrence ?? "ONCE",
      departments: { create: [{ departmentId: srhd.id }, { departmentId: pcar.id }] },
    },
  });
  return { term, srhd, pcar, srhdDirector, srhdVolunteer, pcarDirector, pcarVolunteer, course };
}

beforeEach(async () => { await resetDb(); });
afterEach(async () => { await resetDb(); });

it("a director sees only their own department's rows", async () => {
  const { srhdDirector, srhdVolunteer, pcarVolunteer, course } = await seed();
  const ids = (await getCourseCompletion(course.id, srhdDirector.id)).map((r) => r.personId);
  expect(ids).toContain(srhdVolunteer.id);
  expect(ids).not.toContain(pcarVolunteer.id);
  expect((await getCourseCompletion(course.id, srhdDirector.id)).every((r) => r.departmentCode === "SRHD")).toBe(true);
});

it("the course shows in a director's course list, with only their departments", async () => {
  const { srhdDirector, srhd, course } = await seed();
  expect(await directorCompletionCourses(srhdDirector.id)).toEqual([{ id: course.id, title: "CLIA", departmentIds: [srhd.id] }]);
  expect(await listCoursesForDashboard(srhdDirector.id)).toEqual([{ id: course.id, title: "CLIA" }]);
});

it("with the setting off, a director sees nothing and is refused", async () => {
  const { srhdDirector, course } = await seed({ directorsSeeCompletion: false });
  expect(await directorCompletionCourses(srhdDirector.id)).toEqual([]);
  await expect(getCourseCompletion(course.id, srhdDirector.id)).rejects.toBeInstanceOf(LearningAuthError);
});

it("a volunteer is refused even when directors can see completion", async () => {
  const { srhdVolunteer, course } = await seed();
  expect(await directorCompletionCourses(srhdVolunteer.id)).toEqual([]);
  await expect(getCourseCompletion(course.id, srhdVolunteer.id)).rejects.toBeInstanceOf(LearningAuthError);
});

it("a director of a department the course is not assigned to is refused", async () => {
  const { term, course } = await seed();
  const other = await prisma.department.create({ data: { code: "EDUC", name: "Education" } });
  const outsider = await prisma.person.create({ data: { name: "Ola", status: "ACTIVE" } });
  await prisma.termMembership.create({ data: { personId: outsider.id, termId: term.id, departmentId: other.id, status: "ACTIVE", kind: "DIRECTOR" } });
  await expect(getCourseCompletion(course.id, outsider.id)).rejects.toBeInstanceOf(LearningAuthError);
});

it("a director cannot reset anyone's progress (that still needs course management)", async () => {
  const { srhdDirector, srhdVolunteer, course } = await seed();
  await expect(resetCourseProgress(srhdVolunteer.id, course.id, srhdDirector.id)).rejects.toBeInstanceOf(LearningAuthError);
});

it("an ANNUAL course lists a pass over 12 months old as not started, and a recent one as complete", async () => {
  const { srhdDirector, srhdVolunteer, course, term } = await seed({ recurrence: "ANNUAL" });
  const prior = await prisma.term.create({
    data: { code: "FA25", name: "Prior", status: "ARCHIVED", startDate: new Date("2025-01-01"), endDate: new Date("2025-06-30") },
  });
  const second = await prisma.person.create({ data: { name: "Wes", status: "ACTIVE" } });
  const srhdId = (await prisma.department.findUniqueOrThrow({ where: { code: "SRHD" } })).id;
  await prisma.termMembership.create({ data: { personId: second.id, termId: term.id, departmentId: srhdId, status: "ACTIVE", kind: "VOLUNTEER" } });
  await prisma.courseProgress.create({
    data: { personId: srhdVolunteer.id, courseId: course.id, termId: prior.id, status: "COMPLETE", lessonStatus: "completed", completedAt: new Date(Date.now() - 13 * MONTH), scoreRaw: 100 },
  });
  await prisma.courseProgress.create({
    data: { personId: second.id, courseId: course.id, termId: prior.id, status: "COMPLETE", lessonStatus: "completed", completedAt: new Date(Date.now() - 2 * MONTH), scoreRaw: 100 },
  });
  const rows = await getCourseCompletion(course.id, srhdDirector.id);
  expect(rows.find((r) => r.personId === srhdVolunteer.id)).toMatchObject({ status: "NOT_STARTED", completedAt: null, scoreRaw: null });
  expect(rows.find((r) => r.personId === second.id)).toMatchObject({ status: "COMPLETE", scoreRaw: 100 });
});
