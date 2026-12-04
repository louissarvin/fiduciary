-- CreateTable
CREATE TABLE "ScanCursor" (
    "topicId" TEXT NOT NULL,
    "lastTs" TEXT NOT NULL,
    "caughtUpAt" TIMESTAMP(3),
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "ScanCursor_pkey" PRIMARY KEY ("topicId")
);

-- CreateTable
CREATE TABLE "ConsentMessage" (
    "id" TEXT NOT NULL,
    "topicId" TEXT NOT NULL,
    "seq" INTEGER NOT NULL,
    "ts" TEXT NOT NULL,
    "payer" TEXT NOT NULL,
    "txId" TEXT,
    "kind" TEXT NOT NULL,
    "agent" TEXT,
    "agentId" TEXT,
    "caseId" TEXT,
    "body" JSONB NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "ConsentMessage_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "ConsentMessage_kind_agent_idx" ON "ConsentMessage"("kind", "agent");

-- CreateIndex
CREATE INDEX "ConsentMessage_kind_caseId_idx" ON "ConsentMessage"("kind", "caseId");

-- CreateIndex
CREATE UNIQUE INDEX "ConsentMessage_topicId_seq_key" ON "ConsentMessage"("topicId", "seq");

-- CreateIndex
CREATE UNIQUE INDEX "Enrollment_agentId_live_key" ON "Enrollment"("agentId") WHERE (status IN ('PENDING_PAYMENT', 'ACTIVE', 'IN_CASE'));

