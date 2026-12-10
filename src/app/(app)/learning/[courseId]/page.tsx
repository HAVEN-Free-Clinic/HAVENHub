import Link from "next/link";
import { notFound } from "next/navigation";
import { requireModuleAccess } from "@/platform/auth/session";
import { PageHeader } from "@/platform/ui/page-header";
import { Alert } from "@/platform/ui/alert";
import { prisma } from "@/platform/db";
import { getCourseForLearner } from "@/modules/learning/services/enrollment";
import { getVideoCourseForLearner } from "@/modules/learning/services/video-progress";
import { LearningAuthError, MakeupNotOwedError } from "@/modules/learning/services/errors";
import { ScormPlayer } from "./ScormPlayer";
import { VideoCoursePlayer } from "./VideoCoursePlayer";
import { SetBreadcrumbLeaf } from "@/platform/ui/breadcrumb-context";
import { buttonClasses } from "@/platform/ui/button";
import { getActiveTerm } from "@/platform/terms/active-term";
import { changeRequestHref } from "@/modules/learning/engine/change-request";
import { directorCompletionCourses } from "@/modules/learning/services/dashboard";

/**
 * Directors get a "Request a change" link on every course they can open, so a
 * department can ask IT to fix or update its own course (the CLIA tests, say)
 * without course management access. Volunteers don't see it.
 */
async function isActiveDirector(personId: string): Promise<boolean> {
  const term = await getActiveTerm();
  if (!term) return false;
  const n = await prisma.termMembership.count({ where: { personId, termId: term.id, kind: "DIRECTOR", status: "ACTIVE" } });
  return n > 0;
}

/**
 * A director's header actions: Request a change, plus "See who has passed"
 * when this course lets its departments' directors see completion.
 */
function DirectorActions({ courseId, title, canSeeResults }: { courseId: string; title: string; canSeeResults: boolean }) {
  return (
    <div className="flex flex-wrap gap-2">
      {canSeeResults && (
        <Link href={`/learning/dashboard?course=${courseId}`} className={buttonClasses("outline", "md")}>
          See who has passed
        </Link>
      )}
      <Link href={changeRequestHref(title)} className={buttonClasses("outline", "md")}>
        Request a change
      </Link>
    </div>
  );
}

export default async function LearningCoursePage({
  params,
}: {
  params: Promise<{ courseId: string }>;
}) {
  const person = await requireModuleAccess("learning");
  const { courseId } = await params;

  const kind = (await prisma.course.findUnique({ where: { id: courseId }, select: { kind: true } }))?.kind;
  if (!kind) notFound();
  const director = await isActiveDirector(person.personId);
  const canSeeResults = director && (await directorCompletionCourses(person.personId)).some((c) => c.id === courseId);

  if (kind === "VIDEO") {
    let course;
    try {
      course = await getVideoCourseForLearner(person.personId, courseId);
    } catch (err) {
      // Someone who does not owe the makeup gets an explanation, not a 404:
      // they may well have followed a link from a member who does.
      if (err instanceof MakeupNotOwedError) {
        return (
          <>
            <PageHeader title="Online makeup" />
            <Alert tone="info" className="mt-6">
              {err.message}
            </Alert>
          </>
        );
      }
      if (err instanceof LearningAuthError) notFound();
      throw err;
    }
    return (
      <>
        <SetBreadcrumbLeaf label={course.title} />
        <PageHeader
          title={course.title}
          description={course.description ?? undefined}
          action={
          director ? <DirectorActions courseId={course.id} title={course.title} canSeeResults={canSeeResults} /> : undefined
        }
        />
        <div className="mt-6">
          <VideoCoursePlayer course={course} />
        </div>
      </>
    );
  }

  let course;
  try {
    course = await getCourseForLearner(person.personId, courseId);
  } catch (err) {
    if (err instanceof LearningAuthError) notFound();
    throw err;
  }

  return (
    <>
      <SetBreadcrumbLeaf label={course.title} />
      <PageHeader
        title={course.title}
        description={course.description ?? undefined}
        action={
          director ? <DirectorActions courseId={course.id} title={course.title} canSeeResults={canSeeResults} /> : undefined
        }
      />
      <div className="mt-6 space-y-4">
        {course.scos.length > 0 ? (
          <ScormPlayer courseId={course.id} scos={course.scos} />
        ) : (
          <p className="text-sm text-muted-foreground">This course has no content uploaded yet. Check back soon.</p>
        )}
      </div>
    </>
  );
}
