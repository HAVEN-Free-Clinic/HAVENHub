import { readFileSync } from "node:fs";
import path from "node:path";
import { expect, test, type FrameLocator } from "@playwright/test";
import { loginAs } from "./auth";
import { prisma, tag } from "./fixtures";

/**
 * A quiz-style SCORM 1.2 package (e2e/scorm-quiz-package) uploaded through the
 * manage page and taken in the real player. The package scores itself and
 * reports passed or failed, so this covers the path a hand-built quiz relies on:
 * upload, the player's SCORM API, a failed attempt that must not clear the
 * learner, a retake that does, and the saved state coming back on reload.
 */

const FIXTURE = path.join(__dirname, "scorm-quiz-package");
const FILES = ["index.html", "config.js", "quiz.js", "style.css", "imsmanifest.xml"];

// CRC-32 for the zip headers
const CRC_TABLE = Array.from({ length: 256 }, (_, n) => {
  let c = n;
  for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  return c >>> 0;
});
function crc32(buf: Buffer): number {
  let c = 0xffffffff;
  for (const b of buf) c = CRC_TABLE[(c ^ b) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

/** Zips the fixture folder, uncompressed, so the test needs no zip dependency. */
function zipFixture(): Buffer {
  const parts: Buffer[] = [];
  const central: Buffer[] = [];
  let offset = 0;
  for (const name of FILES) {
    const data = readFileSync(path.join(FIXTURE, name));
    const nameBuf = Buffer.from(name);
    const crc = crc32(data);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(data.length, 18);
    local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(nameBuf.length, 26);
    parts.push(local, nameBuf, data);
    const entry = Buffer.alloc(46);
    entry.writeUInt32LE(0x02014b50, 0);
    entry.writeUInt16LE(20, 4);
    entry.writeUInt16LE(20, 6);
    entry.writeUInt32LE(crc, 16);
    entry.writeUInt32LE(data.length, 20);
    entry.writeUInt32LE(data.length, 24);
    entry.writeUInt16LE(nameBuf.length, 28);
    entry.writeUInt32LE(offset, 42);
    central.push(entry, nameBuf);
    offset += local.length + nameBuf.length + data.length;
  }
  const cd = Buffer.concat(central);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(FILES.length, 8);
  end.writeUInt16LE(FILES.length, 10);
  end.writeUInt32LE(cd.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...parts, cd, end]);
}

let courseId = "";

test.beforeEach(async () => {
  // ITCM only, like seedCourseWithPackage: the admin is an ITCM director, and
  // an org-wide course would gate the other dev users mid-run.
  const department = await prisma.department.findUniqueOrThrow({ where: { code: "ITCM" } });
  const course = await prisma.course.create({
    data: {
      title: `E2E Quiz ${tag()}`,
      isActive: true,
      assignToAll: false,
      departments: { create: [{ departmentId: department.id }] },
    },
  });
  courseId = course.id;
});

test.afterEach(async () => {
  // Progress rows cascade with the course.
  await prisma.course.delete({ where: { id: courseId } }).catch((e) => console.warn("[e2e cleanup] delete failed:", e));
});

/** Answers the history question and steps past the unscored review page. */
async function startTest(quiz: FrameLocator) {
  await quiz.locator("#next").click(); // overview
  await quiz.locator('input[name="H1"][value="1"]').check();
  await quiz.locator("#next").click(); // history
  await quiz.locator("#next").click(); // review
}

test("learning: a self-scoring quiz package fails, then passes and clears the course", async ({ page }) => {
  await loginAs(page, "admin");

  // Upload through the manage page
  await page.goto(`/learning/manage/${courseId}`);
  await page.locator('input[type="file"][name="package"]').setInputFiles({
    name: "e2e-quiz.zip",
    mimeType: "application/zip",
    buffer: zipFixture(),
  });
  await page.getByRole("button", { name: "Upload package" }).click();
  await expect(page.getByText(/Uploaded .*SCORM 1\.2/)).toBeVisible();

  // First attempt: one wrong answer
  await page.goto(`/learning/${courseId}`);
  const quiz = page.frameLocator('iframe[title="Course content"]');
  await startTest(quiz);
  await quiz.locator('input[name="Q1"][value="2"]').check();
  await quiz.locator('input[name="Q2"][value="1"]').check();
  await quiz.locator('input[name="Q2"][value="2"]').check();
  await quiz.locator("#submit").click();
  await expect(quiz.getByText("Score: 50%.")).toBeVisible();

  await expect
    .poll(async () => (await prisma.scoProgress.findFirst({ where: { courseId } }))?.lessonStatus ?? null)
    .toBe("failed");
  const failed = await prisma.courseProgress.findFirst({ where: { courseId } });
  expect(failed?.status).not.toBe("COMPLETE");

  // Retake: fix the wrong answer (the others stay filled in)
  await quiz.locator("#again").click();
  await quiz.locator('input[name="Q1"][value="1"]').check();
  await quiz.locator("#submit").click();
  await expect(quiz.getByText("You passed with 100%.")).toBeVisible();

  await expect
    .poll(async () => (await prisma.courseProgress.findFirst({ where: { courseId } }))?.status ?? null)
    .toBe("COMPLETE");
  const sco = await prisma.scoProgress.findFirst({ where: { courseId } });
  // The package reports "passed"; the Hub latches a finished SCO and stores it
  // as "completed" (persistScoCmi), so either means done.
  expect(["passed", "completed"]).toContain(sco?.lessonStatus);
  expect(sco?.completedAt).not.toBeNull();
  expect(sco?.scoreRaw).toBe(100);
  // The history answer and attempt count ride along in suspend_data
  const saved = JSON.parse(sco?.suspendData ?? "{}");
  expect(saved.history?.H1?.choice).toBe("1");
  expect(saved.attempts).toBe(2);

  // Reopening shows the pass that the player handed back to the package
  await page.reload();
  await expect(
    page.frameLocator('iframe[title="Course content"]').getByText("You have already passed this test")
  ).toBeVisible();
});
