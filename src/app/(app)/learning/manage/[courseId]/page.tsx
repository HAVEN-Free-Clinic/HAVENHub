import Link from "next/link";
import { notFound } from "next/navigation";
import { ActiveBadge } from "@/platform/ui/active-badge";
import { requirePermission } from "@/platform/auth/session";
import { scopeEditorDepartments } from "@/platform/departments";
import { PageHeader } from "@/platform/ui/page-header";
import { buttonClasses } from "@/platform/ui/button";
import { SectionHeader } from "@/platform/ui/section-header";
import { Card } from "@/platform/ui/card";
import { Input, Textarea, Field } from "@/platform/ui/input";
import { Checkbox, CheckboxGroup } from "@/platform/ui/checkbox";
import { Select } from "@/platform/ui/select";
import { Alert } from "@/platform/ui/alert";
import { FormActions } from "@/platform/ui/form";
import { SubmitButton } from "@/platform/ui/submit-button";
import { getCourseForEdit } from "@/modules/learning/services/courses";
import { formatDateOnly } from "@/platform/dates";
import { getDisplayTimeZone } from "@/platform/dates/resolve";
import { supportsPresignedUpload } from "@/platform/storage";
import { updateCourseAction, setAssignmentAction } from "../actions";
import { UploadPackageForm } from "./UploadPackageForm";
import { VideoCourseEditor } from "./VideoCourseEditor";
import { SetBreadcrumbLeaf } from "@/platform/ui/breadcrumb-context";

/**
 * Server Actions run on the route that invokes them, so this covers the SCORM
 * ingest (audit 14, scorm-ingest-serial-uploads). ingestUploadedPackageAction
 * reads a package of up to 75 MB out of R2, unzips it, and writes back as many
 * as 2000 objects; even at eight concurrent writes a large real package is tens
 * of seconds of vendor round trips, and the platform default is nowhere near
 * that. A timeout mid-write is not just a slow save: files land under a fresh
 * prefix BEFORE the DB manifest update, so the course keeps serving the old
 * package while a half-written prefix is orphaned in storage, and the admin sees
 * a generic action failure with nothing to retry against. 300 is the ceiling the
 * cron routes already use.
 */
export const maxDuration = 300;

export default async function EditCoursePage({
  params,
}: {
  params: Promise<{ courseId: string }>;
}) {
  await requirePermission("learning.manage_courses");
  const { courseId } = await params;
  const course = await getCourseForEdit(courseId);
  if (!course) notFound();
  const zone = await getDisplayTimeZone();
  const assignedDeptIds = new Set(course.departments.map((d) => d.departmentId));
  // Include already-assigned departments even if now inactive, so a deactivated
  // assignment isn't dropped by this replace-set form's next save (#21).
  const departments = await scopeEditorDepartments([...assignedDeptIds]);
  const isAssigned = course.assignToAll || course.departments.length > 0;
  const isVideo = course.kind === "VIDEO";
  const hasContent = isVideo ? course.videoReady : course.scormEntryHref != null;

  return (
    <>
      <SetBreadcrumbLeaf label={course.title} />
      <PageHeader
        title={course.title}
        status={<ActiveBadge active={course.isActive} />}
        // The only way into the player for someone who manages the course:
        // a makeup course is deliberately unassigned, so it never appears on
        // the Learning list, and the player's preview (video-progress.ts)
        // otherwise has no door. Says "Preview" rather than "Open" because
        // nothing a manager does behind this link is recorded.
        //
        // A SCORM course previews by opening its entry file straight from the
        // package route, which already admits learning.manage_courses holders.
        // Opened on its own the package finds no SCORM API (that lives only on
        // the player page), so nothing is saved and nobody's progress moves.
        // A plain anchor rather than Link: the target is a route handler, not
        // a page, and it opens in a new tab so the editor stays put.
        action={
          isVideo ? (
            <Link href={`/learning/${course.id}`} className={buttonClasses("outline", "md")}>
              Preview course
            </Link>
          ) : course.scormEntryHref ? (
            <a
              href={`/learning/play/${course.id}/${course.scormEntryHref}`}
              target="_blank"
              rel="noopener noreferrer"
              className={buttonClasses("outline", "md")}
            >
              Preview course
            </a>
          ) : undefined
        }
      />
      <div className="mt-6 grid max-w-3xl gap-8">
        {course.isActive && isAssigned && !hasContent && (
          <Alert tone="warning">
            {isVideo
              ? "This course is assigned but is not finished yet, so it is hidden from members and does not count toward onboarding. Every section needs a video, a length, and at least one question with a right answer."
              : "This course is assigned but has no SCORM package yet, so it is hidden from members and does not count toward onboarding. Upload a package below to make it visible and required."}
          </Alert>
        )}
        {/* space-y-4 and a heading, matching the Assignment peer below. Three
            sections stacked here: this one was an unlabelled Card, Assignment a
            labelled Card, and SCORM a labelled bare div. Same rank, three
            containers. */}
        <Card className="space-y-4">
          <SectionHeader level="title">Course</SectionHeader>
          <form action={updateCourseAction}>
            <input type="hidden" name="courseId" value={course.id} />
            <div className="space-y-4">
              <Field label="Title">
                <Input name="title" defaultValue={course.title} required />
              </Field>
              <Field label="Description">
                <Textarea name="description" defaultValue={course.description ?? ""} placeholder="Description" />
              </Field>
              <Field
                label="Recurrence"
                hint="Retake each term takes effect next term: people already complete this term keep their status. Retake every 12 months counts each person's pass for a year from the day they passed, then the course is due for them again."
              >
                <Select name="recurrence" defaultValue={course.recurrence} className="max-w-xs">
                  <option value="ONCE">Complete once, cleared forever</option>
                  <option value="PER_TERM">Retake each term</option>
                  {/* SCORM only; updateCourse refuses it for VIDEO. */}
                  {(!isVideo || course.recurrence === "ANNUAL") && (
                    <option value="ANNUAL">Retake every 12 months from completion</option>
                  )}
                </Select>
              </Field>
              <Checkbox name="isActive" defaultChecked={course.isActive} label="Active" />
            </div>
            <FormActions>
              <SubmitButton>Save course</SubmitButton>
            </FormActions>
          </form>
        </Card>

        <Card className="space-y-4">
          <SectionHeader level="title">Assignment</SectionHeader>
          <form action={setAssignmentAction}>
            <input type="hidden" name="courseId" value={course.id} />
            <div className="space-y-4">
              <Checkbox
                name="assignToAll"
                defaultChecked={course.assignToAll}
                label="Assign to all departments"
              />
              <Field label="Audience">
                <Select name="audience" defaultValue={course.audience} className="max-w-xs">
                  <option value="EVERYONE">Everyone</option>
                  <option value="DIRECTORS">Directors only</option>
                  <option value="VOLUNTEERS">Volunteers only</option>
                </Select>
              </Field>
              <Checkbox
                name="countsForClearance"
                defaultChecked={course.countsForClearance}
                label="Counts toward clearance"
                hint="Untick for a skill check that should not stop anyone from volunteering. People it is assigned to can still take it and see their score, but it never blocks onboarding or the schedule."
              />
              <Checkbox
                name="directorsSeeCompletion"
                defaultChecked={course.directorsSeeCompletion}
                label="Directors of these departments can see who passed"
                hint="They see this course's completion list for their own department only."
              />
              {/* Visible legend: this card's title is "Assignment" and it holds
                  three unrelated controls, so the department list earns its own
                  name on screen as well as in the accessibility tree. */}
              <CheckboxGroup legend="Departments">
                <div className="grid grid-cols-1 gap-1 text-sm sm:grid-cols-2">
                  {departments.map((d) => (
                    <Checkbox
                      key={d.id}
                      name="departmentIds"
                      value={d.id}
                      defaultChecked={assignedDeptIds.has(d.id)}
                      label={
                        <>
                          {d.name}
                          {!d.isActive && (
                            <span className="text-muted-foreground"> (inactive)</span>
                          )}
                        </>
                      }
                    />
                  ))}
                </div>
              </CheckboxGroup>
            </div>
            <FormActions>
              <SubmitButton>Save assignment</SubmitButton>
            </FormActions>
          </form>
        </Card>

        {isVideo ? (
          <VideoCourseEditor courseId={course.id} />
        ) : (
          <Card className="space-y-4">
            <SectionHeader level="title">SCORM package</SectionHeader>
            <p className="text-sm text-muted-foreground">
              {course.scormEntryHref
                ? `Uploaded${course.scormUploadedAt ? ` ${formatDateOnly(course.scormUploadedAt, zone)}` : ""} · launch: ${course.scormEntryHref} · SCORM ${course.scormVersion ?? "1.2"}`
                : "No package uploaded yet."}
            </p>
            <UploadPackageForm courseId={course.id} hasPackage={course.scormEntryHref != null} supportsPresignedUpload={supportsPresignedUpload} />
          </Card>
        )}
      </div>
    </>
  );
}
