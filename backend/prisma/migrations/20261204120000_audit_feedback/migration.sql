-- Additive only: new table for validation replies; no existing table is altered.
-- CreateTable
CREATE TABLE "AuditFeedback" (
    "id" TEXT NOT NULL,
    "auditId" TEXT NOT NULL,
    "useful" INTEGER NOT NULL,
    "wouldPay" BOOLEAN NOT NULL,
    "note" TEXT,
    "client" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "AuditFeedback_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "AuditFeedback_createdAt_idx" ON "AuditFeedback"("createdAt");

-- CreateIndex
CREATE UNIQUE INDEX "AuditFeedback_auditId_client_key" ON "AuditFeedback"("auditId", "client");

-- AddForeignKey
ALTER TABLE "AuditFeedback" ADD CONSTRAINT "AuditFeedback_auditId_fkey" FOREIGN KEY ("auditId") REFERENCES "Audit"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
