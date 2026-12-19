-- Departments in a recruitment cycle that take no brand-new applicants. Their
-- current members renew, and the ones also listed in transferOpenDepartments
-- still take transfers from other HAVEN departments. Both default to empty, so
-- every existing cycle keeps every department open to everyone.
ALTER TABLE "RecruitmentCycle"
  ADD COLUMN "renewalOnlyDepartments" TEXT[] DEFAULT ARRAY[]::TEXT[],
  ADD COLUMN "transferOpenDepartments" TEXT[] DEFAULT ARRAY[]::TEXT[];
