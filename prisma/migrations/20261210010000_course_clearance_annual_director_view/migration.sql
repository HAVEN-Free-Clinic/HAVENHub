-- Three course settings, all defaulting to how every existing course behaves
-- today, so this migration changes nothing until a course manager opts in:
--
--   ANNUAL recurrence: a completion lasts 12 months from when it happened.
--   countsForClearance: false keeps an assigned course out of the clearance gate.
--   directorsSeeCompletion: lets an assigned department's directors see who
--   has passed, for their own department only.
ALTER TYPE "CourseRecurrence" ADD VALUE 'ANNUAL';

ALTER TABLE "Course"
  ADD COLUMN "countsForClearance" BOOLEAN NOT NULL DEFAULT true,
  ADD COLUMN "directorsSeeCompletion" BOOLEAN NOT NULL DEFAULT false;
