-- Departments in a recruitment cycle that only take returning members. Defaults
-- to empty, so every existing cycle keeps every department open to everyone.
ALTER TABLE "RecruitmentCycle"
  ADD COLUMN "renewalOnlyDepartments" TEXT[] DEFAULT ARRAY[]::TEXT[];
