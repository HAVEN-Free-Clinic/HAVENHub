import { requireModuleAccess } from "@/platform/auth/session";
import { can } from "@/platform/rbac/engine";
import { PageHeader } from "@/platform/ui/page-header";
import { SectionHeader } from "@/platform/ui/section-header";
import { TextLink } from "@/platform/ui/text-link";
import { getMyCourses } from "@/modules/learning/services/enrollment";
import { directorCompletionCourses } from "@/modules/learning/services/dashboard";
import { AssignedCourseCard } from "@/modules/learning/components/assigned-course-card";

export default async function LearningPage() {
  const person = await requireModuleAccess("learning");
  const [courses, canViewAll] = await Promise.all([
    getMyCourses(person.personId),
    can(person.personId, "learning.view_progress"),
  ]);
  // Course completion is in the nav for learning.view_progress holders. A
  // director who can see completion only for their own department's courses
  // has no nav entry, so those courses are linked from here instead.
  const tracked = canViewAll ? [] : await directorCompletionCourses(person.personId);

  return (
    <>
      <PageHeader title="My courses" description="Complete the training courses assigned to your department." />
      <div className="mt-6 max-w-2xl space-y-3">
        {courses.length === 0 && (
          <p className="text-sm text-muted-foreground">You have no assigned courses right now.</p>
        )}
        {courses.map((c) => (
          <AssignedCourseCard key={c.id} course={c} href={`/learning/${c.id}`} />
        ))}
      </div>
      {tracked.length > 0 && (
        <section className="mt-10 max-w-2xl space-y-3">
          <SectionHeader>Your department&apos;s results</SectionHeader>
          <ul className="space-y-2 text-sm">
            {tracked.map((c) => (
              <li key={c.id}>
                <TextLink href={`/learning/dashboard?course=${c.id}`}>See who has passed {c.title}</TextLink>
              </li>
            ))}
          </ul>
        </section>
      )}
    </>
  );
}
