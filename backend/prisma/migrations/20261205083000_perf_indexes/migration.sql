-- Indexes only; no table or row is changed. Plain CREATE INDEX: CONCURRENTLY cannot run inside a migration transaction,
-- and every affected table is small enough that the build lock lasts milliseconds.
-- Case_status_idx is superseded by Case_status_createdAt_idx, whose leading column serves the same lookups.

-- DropIndex
DROP INDEX "Case_status_idx";

-- CreateIndex
CREATE INDEX "Case_status_createdAt_idx" ON "Case"("status", "createdAt");

-- CreateIndex
CREATE INDEX "Case_enrollmentId_createdAt_idx" ON "Case"("enrollmentId", "createdAt");

-- CreateIndex
CREATE INDEX "Case_createdAt_id_idx" ON "Case"("createdAt", "id");

-- CreateIndex
CREATE INDEX "DocketEvent_caseId_type_createdAt_idx" ON "DocketEvent"("caseId", "type", "createdAt");

-- CreateIndex
CREATE INDEX "LedgerEntry_createdAt_idx" ON "LedgerEntry"("createdAt") WHERE ("hcsSeq" IS NULL);
