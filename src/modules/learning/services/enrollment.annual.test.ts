import { afterEach, beforeEach, expect, it } from "vitest";
import { resetDb } from "@/platform/test/db";
import { prisma } from "@/platform/db";
import { getMyCourses, getCourseForLearner, persistScoCmi } from "./enrollment";

/**
 * ANNUAL courses: a pass counts for 12 months from completedAt, then the course
 * is due again and the next attempt starts clean. These go through the real
 * write path (persistScoCmi) and readers, with completedAt moved into the past
 * directly where a test needs an old pass.
 */

const MONTH = 30 * 24 * 60 * 60 * 1000;
const done = { lessonStatus: "completed", scoreRaw: 100, suspendData: "passed=1", lessonLocation: null };

async function seed(opts: { countsForClearance?: boolean } = {}) {
  const dept = await prisma.department.create({ data: { code: "SRHD", name: "SRHD" } });
  const learner = await prisma.person.create({ data: { name: "Lee", status: "ACTIVE" } });
  const prior = await prisma.term.create({
    data: { code: "FA25", name: "Prior", status: "ARCHIVED", startDate: new Date("2025-01-01"), endDate: new Date("2025-06-30") },
  });
  const now = new Date();
  const term = await prisma.term.create({
    data: {
      code: "SP27",
      name: "Current",
      status: "ACTIVE",
      startDate: new Date(now.getTime() - 2 * MONTH),
      endDate: new Date(now.getTime() + 4 * MONTH),
    },
  });
  await prisma.termMembership.create({
    data: { personId: learner.id, termId: term.id, departmentId: dept.id, status: "ACTIVE", kind: "VOLUNTEER" },
  });
  const course = await prisma.course.create({
    data: {
      title: "CLIA",
      scormEntryHref: "index.html",
      scormVersion: "1.2",
      recurrence: "ANNUAL",
      countsForClearance: opts.countsForClearance ?? true,
      scormScos: [{ id: "sco-0", title: "Test", href: "index.html" }],
      departments: { create: [{ departmentId: dept.id }] },
    },
  });
  return { learner, course, prior, term };
}

/** A pass recorded `monthsAgo` months back, in `termId`. */
async function seedPass(personId: string, courseId: string, termId: string, monthsAgo: number) {
  const completedAt = new Date(Date.now() - monthsAgo * MONTH);
  await prisma.scoProgress.create({
    data: { personId, courseId, scoId: "sco-0", termId, lessonStatus: "completed", completedAt, scoreRaw: 100, suspendData: "passed=1" },
  });
  await prisma.courseProgress.create({
    data: { personId, courseId, termId, status: "COMPLETE", lessonStatus: "completed", completedAt, scoreRaw: 100 },
  });
}

beforeEach(async () => { await resetDb(); });
afterEach(async () => { await resetDb(); });

it("a pass this year reads COMPLETE", async () => {
  const { learner, course } = await seed();
  await persistScoCmi(learner.id, course.id, "sco-0", done);
  const row = (await getMyCourses(learner.id)).find((c) => c.id === course.id);
  expect(row?.status).toBe("COMPLETE");
  expect(row?.recurrence).toBe("ANNUAL");
});

it("a pass from 11 months ago, in an earlier term, still reads COMPLETE", async () => {
  const { learner, course, prior } = await seed();
  await seedPass(learner.id, course.id, prior.id, 11);
  expect((await getMyCourses(learner.id)).find((c) => c.id === course.id)?.status).toBe("COMPLETE");
  expect((await getCourseForLearner(learner.id, course.id)).status).toBe("COMPLETE");
});

it("a pass from 13 months ago reads NOT_STARTED: the course is due again", async () => {
  const { learner, course, prior } = await seed();
  await seedPass(learner.id, course.id, prior.id, 13);
  expect((await getMyCourses(learner.id)).find((c) => c.id === course.id)?.status).toBe("NOT_STARTED");
});

it("after expiry the player opens clean, without the old pass's state", async () => {
  const { learner, course, prior } = await seed();
  await seedPass(learner.id, course.id, prior.id, 13);
  const player = await getCourseForLearner(learner.id, course.id);
  expect(player.status).toBe("NOT_STARTED");
  expect(player.scos[0].cmi).toEqual({ lessonStatus: null, scoreRaw: null, suspendData: null, lessonLocation: null });
});

it("while the pass is current the player resumes it (no fresh row is forked)", async () => {
  const { learner, course, prior } = await seed();
  await seedPass(learner.id, course.id, prior.id, 3);
  const player = await getCourseForLearner(learner.id, course.id);
  expect(player.scos[0].cmi.lessonStatus).toBe("completed");
  // A review re-open's autocommit keeps writing the same row.
  await persistScoCmi(learner.id, course.id, "sco-0", { lessonStatus: "incomplete", scoreRaw: null, suspendData: null, lessonLocation: null });
  const rows = await prisma.courseProgress.findMany({ where: { personId: learner.id, courseId: course.id } });
  expect(rows).toHaveLength(1);
  expect(rows[0].termId).toBe(prior.id);
  expect(rows[0].status).toBe("COMPLETE");
});

it("a retake after expiry starts a new row in the active term and keeps the old pass on record", async () => {
  const { learner, course, prior, term } = await seed();
  await seedPass(learner.id, course.id, prior.id, 13);

  await persistScoCmi(learner.id, course.id, "sco-0", { lessonStatus: "incomplete", scoreRaw: 60, suspendData: null, lessonLocation: null });
  expect((await getMyCourses(learner.id)).find((c) => c.id === course.id)?.status).toBe("IN_PROGRESS");

  await persistScoCmi(learner.id, course.id, "sco-0", done);
  expect((await getMyCourses(learner.id)).find((c) => c.id === course.id)?.status).toBe("COMPLETE");

  const rows = await prisma.courseProgress.findMany({ where: { personId: learner.id, courseId: course.id }, orderBy: { completedAt: "asc" } });
  expect(rows.map((r) => r.termId)).toEqual([prior.id, term.id]);
  expect(rows[1].completedAt!.getTime()).toBeGreaterThan(Date.now() - MONTH);
});

it("a pass that expired inside the current term is cleared and retaken, not re-latched", async () => {
  const { learner, course, term } = await seed();
  // Only possible with a term longer than a year, but the write path must not
  // keep an expired latch forever if it happens.
  await seedPass(learner.id, course.id, term.id, 13);
  expect((await getCourseForLearner(learner.id, course.id)).scos[0].cmi.lessonStatus).toBeNull();

  await persistScoCmi(learner.id, course.id, "sco-0", { lessonStatus: "incomplete", scoreRaw: null, suspendData: null, lessonLocation: null });
  const afterStart = await prisma.courseProgress.findUniqueOrThrow({
    where: { personId_courseId_termId: { personId: learner.id, courseId: course.id, termId: term.id } },
  });
  expect(afterStart.completedAt).toBeNull();
  expect(afterStart.status).toBe("IN_PROGRESS");

  await persistScoCmi(learner.id, course.id, "sco-0", done);
  expect((await getMyCourses(learner.id)).find((c) => c.id === course.id)?.status).toBe("COMPLETE");
});

it("getMyCourses carries countsForClearance", async () => {
  const { learner, course } = await seed({ countsForClearance: false });
  const row = (await getMyCourses(learner.id)).find((c) => c.id === course.id);
  expect(row?.countsForClearance).toBe(false);
});
