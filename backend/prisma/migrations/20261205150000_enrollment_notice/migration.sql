-- Additive: nullable notice column; the live-agent unique index also covers NOTICE.
-- No row holds status NOTICE before this migration, so the rebuilt index cannot hit a duplicate.
-- AlterTable
ALTER TABLE "Enrollment" ADD COLUMN "noticeAt" TIMESTAMP(3);

-- RecreateIndex
DROP INDEX "Enrollment_agentId_live_key";
CREATE UNIQUE INDEX "Enrollment_agentId_live_key" ON "Enrollment"("agentId") WHERE (status IN ('PENDING_PAYMENT', 'ACTIVE', 'NOTICE', 'IN_CASE'));
