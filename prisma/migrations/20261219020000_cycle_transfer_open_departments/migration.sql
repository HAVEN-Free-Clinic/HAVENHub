-- The departments closed to new applicants that still take transfers from
-- other HAVEN departments. Defaults to empty, so no cycle changes until someone
-- picks that setting.
ALTER TABLE "RecruitmentCycle"
  ADD COLUMN "transferOpenDepartments" TEXT[] DEFAULT ARRAY[]::TEXT[];
