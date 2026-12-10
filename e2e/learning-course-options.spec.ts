import { expect, test } from "@playwright/test";
import { loginAs } from "./auth";
import { prisma, tag } from "./fixtures";

/**
 * The three course settings on the manage page, end to end:
 *  - "Counts toward clearance" off keeps an assigned course from gating anyone,
 *  - "Retake every 12 months from completion" saves as ANNUAL,
 *  - "Directors of these departments can see who passed" gives the department's
 *    director a completion list for that department only, linked from My
 *    courses, while a volunteer still cannot open it.
 *
 * The course is created with clearance already off: it is assigned to VADM,
 * where the dev director and volunteer live, and a required course would gate
 * them for every other spec running at the same time.
 */

let courseId = "";
let title = "";

test.beforeEach(async () => {
  const vadm = await prisma.department.findUniqueOrThrow({ where: { code: "VADM" } });
  title = `E2E Options ${tag()}`;
  const course = await prisma.course.create({
    data: {
      title,
      isActive: true,
      assignToAll: false,
      // Counts as having a package for assignment; the player is not opened here.
      scormEntryHref: "index.html",
      scormVersion: "1.2",
      countsForClearance: false,
      departments: { create: [{ departmentId: vadm.id }] },
    },
  });
  courseId = course.id;
});

test.afterEach(async () => {
  await prisma.course.delete({ where: { id: courseId } }).catch((e) => console.warn("[e2e cleanup] delete failed:", e));
});

test("learning: course options save, and directors see their department's completion", async ({ browser }) => {
  // Admin turns on the director view and the yearly retake
  const admin = await browser.newPage();
  await loginAs(admin, "admin");
  await admin.goto(`/learning/manage/${courseId}`);
  await expect(admin.getByLabel("Counts toward clearance")).not.toBeChecked();
  await admin.getByLabel("Directors of these departments can see who passed").check();
  await admin.getByRole("button", { name: "Save assignment" }).click();
  await admin.waitForURL(/saved=assignment/);
  await admin.locator('select[name="recurrence"]').selectOption("ANNUAL");
  await admin.getByRole("button", { name: "Save course" }).click();
  await admin.waitForURL(/saved=course/);

  const saved = await prisma.course.findUniqueOrThrow({ where: { id: courseId } });
  expect(saved).toMatchObject({ countsForClearance: false, directorsSeeCompletion: true, recurrence: "ANNUAL" });
  await expect(admin.getByLabel("Counts toward clearance")).not.toBeChecked();
  await expect(admin.getByLabel("Directors of these departments can see who passed")).toBeChecked();
  await admin.close();

  // The dev volunteer has passed it this year
  const volunteerPerson = await prisma.person.findFirstOrThrow({ where: { contactEmail: "dev.volunteer@yale.edu" } });
  const term = await prisma.term.findFirstOrThrow({ where: { status: "ACTIVE" } });
  await prisma.courseProgress.create({
    data: {
      personId: volunteerPerson.id,
      courseId,
      termId: term.id,
      status: "COMPLETE",
      lessonStatus: "completed",
      completedAt: new Date(),
      scoreRaw: 100,
    },
  });

  // The volunteer sees the course, marked as not required, and cannot open the list
  const volunteer = await browser.newPage();
  await loginAs(volunteer, "volunteer");
  await volunteer.goto("/learning");
  const card = volunteer.getByRole("link", { name: new RegExp(title) });
  await expect(card).toContainText("Not required to volunteer");
  await expect(card).toContainText("Retake every 12 months");
  const forbidden = await volunteer.goto(`/learning/dashboard?course=${courseId}`);
  expect(forbidden?.status()).toBe(404);
  await volunteer.close();

  // The director reaches the list from My courses and sees the pass
  const director = await browser.newPage();
  await loginAs(director, "director");
  await director.goto("/learning");
  await director.getByRole("link", { name: `See who has passed ${title}` }).click();
  await expect(director).toHaveURL(new RegExp(`/learning/dashboard\\?course=${courseId}`));
  await expect(director.getByText("Who in your department has completed each course.")).toBeVisible();
  const row = director.getByRole("row", { name: /Dev Volunteer/ });
  await expect(row).toContainText("Complete");
  await expect(row).toContainText("100%");
  // Managing progress still needs course management
  await expect(director.getByRole("button", { name: "Reset" })).toHaveCount(0);
  await director.close();
});
