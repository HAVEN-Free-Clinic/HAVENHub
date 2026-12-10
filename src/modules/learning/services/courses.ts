import type { Course, CourseAudience, CourseKind, CourseRecurrence } from "@prisma/client";
import { Prisma } from "@prisma/client";
import { prisma } from "@/platform/db";
import { can } from "@/platform/rbac/engine";
import { recordAudit } from "@/platform/audit";
import { courseHasContent } from "../engine/assignment";
import { LearningAuthError, LearningValidationError } from "./errors";

async function requireManager(actorId: string): Promise<void> {
  if (!(await can(actorId, "learning.manage_courses"))) {
    throw new LearningAuthError("You do not have permission to manage courses.");
  }
}

export type CourseInput = {
  title: string;
  description?: string | null;
  isActive?: boolean;
  /** Omitted leaves the existing value alone, same convention as isActive below. */
  recurrence?: CourseRecurrence;
  /** Create only: a course's kind is fixed once made, since its content is
   *  either a SCORM package or video sections, never both. */
  kind?: CourseKind;
};

export async function createCourse(input: CourseInput, actorId: string): Promise<Course> {
  await requireManager(actorId);
  const title = input.title.trim();
  if (!title) throw new LearningValidationError("Course title is required.");
  const max = await prisma.course.aggregate({ _max: { position: true } });
  const course = await prisma.course.create({
    data: {
      title,
      description: input.description?.trim() || null,
      isActive: input.isActive ?? true,
      kind: input.kind ?? "SCORM",
      position: (max._max.position ?? -1) + 1,
    },
  });
  await recordAudit({
    actorPersonId: actorId,
    action: "learning.course_create",
    entityType: "Course",
    entityId: course.id,
    after: { title, kind: course.kind },
  });
  return course;
}

export async function updateCourse(id: string, input: CourseInput, actorId: string): Promise<Course> {
  await requireManager(actorId);
  const title = input.title.trim();
  if (!title) throw new LearningValidationError("Course title is required.");
  const existing = await prisma.course.findUnique({ where: { id } });
  if (!existing) throw new LearningValidationError("Course not found.");
  // ANNUAL is SCORM only. A VIDEO course latches each section's pass in the
  // term it was earned, and nothing would reopen those sections when a pass
  // runs out, so a yearly VIDEO course could leave someone unable to retake it.
  if (input.recurrence === "ANNUAL" && existing.kind === "VIDEO") {
    throw new LearningValidationError("Retake every 12 months is only available for SCORM courses.");
  }
  const course = await prisma.course.update({
    where: { id },
    data: {
      title,
      description: input.description?.trim() || null,
      isActive: input.isActive ?? undefined,
      recurrence: input.recurrence ?? undefined,
    },
  });
  await recordAudit({
    actorPersonId: actorId,
    action: "learning.course_update",
    entityType: "Course",
    entityId: id,
    after: { title, isActive: course.isActive, recurrence: course.recurrence },
  });
  return course;
}

export async function setCourseAssignment(
  courseId: string,
  input: {
    departmentIds: string[];
    assignToAll: boolean;
    audience: CourseAudience;
    /** Omitted leaves the existing value alone. */
    countsForClearance?: boolean;
    /** Omitted leaves the existing value alone. */
    directorsSeeCompletion?: boolean;
  },
  actorId: string
): Promise<void> {
  await requireManager(actorId);
  await prisma.$transaction(async (tx) => {
    await tx.course.update({
      where: { id: courseId },
      data: {
        assignToAll: input.assignToAll,
        audience: input.audience,
        countsForClearance: input.countsForClearance ?? undefined,
        directorsSeeCompletion: input.directorsSeeCompletion ?? undefined,
      },
    });
    await tx.courseDepartment.deleteMany({ where: { courseId } });
    if (input.departmentIds.length > 0) {
      await tx.courseDepartment.createMany({
        data: input.departmentIds.map((departmentId) => ({ courseId, departmentId })),
        skipDuplicates: true,
      });
    }
  });
  await recordAudit({
    actorPersonId: actorId,
    action: "learning.course_assign",
    entityType: "Course",
    entityId: courseId,
    after: input as unknown as Prisma.InputJsonValue,
  });
}

export type CourseListRow = {
  id: string;
  title: string;
  isActive: boolean;
  assignToAll: boolean;
  kind: CourseKind;
  /** Has content a learner can complete (see courseHasContent). */
  hasPackage: boolean;
  /** Title of the training cycle this course makes up, when it is one. */
  makeupForCycleTitle: string | null;
};

export async function listCourses(): Promise<CourseListRow[]> {
  const courses = await prisma.course.findMany({
    orderBy: { position: "asc" },
    include: { makeupForCycle: { select: { title: true } } },
  });
  return courses.map((c) => ({
    id: c.id,
    title: c.title,
    isActive: c.isActive,
    assignToAll: c.assignToAll,
    kind: c.kind,
    hasPackage: courseHasContent(c),
    makeupForCycleTitle: c.makeupForCycle?.title ?? null,
  }));
}

export async function getCourseForEdit(id: string) {
  return prisma.course.findUnique({ where: { id }, include: { departments: true } });
}
