-- CreateTable
CREATE TABLE "DirectorDepartmentOffer" (
    "id" TEXT NOT NULL,
    "applicationId" TEXT NOT NULL,
    "departmentCode" TEXT NOT NULL,
    "reason" TEXT NOT NULL,
    "offeredById" TEXT NOT NULL,
    "offeredAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "revokedAt" TIMESTAMP(3),
    "revokedById" TEXT,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "DirectorDepartmentOffer_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "DirectorDepartmentOffer_applicationId_departmentCode_key" ON "DirectorDepartmentOffer"("applicationId", "departmentCode");

-- AddForeignKey
ALTER TABLE "DirectorDepartmentOffer" ADD CONSTRAINT "DirectorDepartmentOffer_applicationId_fkey" FOREIGN KEY ("applicationId") REFERENCES "Application"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "DirectorDepartmentOffer" ADD CONSTRAINT "DirectorDepartmentOffer_offeredById_fkey" FOREIGN KEY ("offeredById") REFERENCES "Person"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "DirectorDepartmentOffer" ADD CONSTRAINT "DirectorDepartmentOffer_revokedById_fkey" FOREIGN KEY ("revokedById") REFERENCES "Person"("id") ON DELETE SET NULL ON UPDATE CASCADE;
