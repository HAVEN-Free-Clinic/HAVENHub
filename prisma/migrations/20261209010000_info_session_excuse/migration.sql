-- AlterTable
ALTER TABLE "Application" ADD COLUMN "infoSessionExcusedAt" TIMESTAMP(3),
ADD COLUMN "infoSessionExcuseReason" TEXT,
ADD COLUMN "infoSessionExcusedById" TEXT;
