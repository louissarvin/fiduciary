-- CreateTable
CREATE TABLE "Payment" (
    "id" TEXT NOT NULL,
    "txId" TEXT NOT NULL,
    "route" TEXT NOT NULL,
    "payer" TEXT NOT NULL,
    "payTo" TEXT NOT NULL,
    "asset" TEXT NOT NULL,
    "amount" TEXT NOT NULL,
    "status" TEXT NOT NULL,
    "refType" TEXT NOT NULL,
    "refId" TEXT NOT NULL,
    "error" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "settledAt" TIMESTAMP(3),

    CONSTRAINT "Payment_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "Origin" (
    "account" TEXT NOT NULL,
    "creator" TEXT,
    "firstFunder" TEXT,
    "createdTs" TEXT NOT NULL,
    "publicKey" TEXT,
    "raw" JSONB NOT NULL,
    "fetchedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "Origin_pkey" PRIMARY KEY ("account")
);

-- CreateTable
CREATE TABLE "Audit" (
    "id" TEXT NOT NULL,
    "account" TEXT NOT NULL,
    "agentId" TEXT,
    "ledgerTopicId" TEXT,
    "endpointUrl" TEXT,
    "payer" TEXT NOT NULL,
    "feeTxId" TEXT NOT NULL,
    "status" TEXT NOT NULL,
    "attempts" INTEGER NOT NULL DEFAULT 0,
    "lockedAt" TIMESTAMP(3),
    "lastError" TEXT,
    "books" JSONB,
    "patterns" JSONB,
    "reconciliation" JSONB,
    "testBuy" JSONB,
    "opinion" TEXT,
    "figures" JSONB,
    "findings" JSONB,
    "hashes" JSONB,
    "opinionSeq" INTEGER,
    "opinionTxId" TEXT,
    "feedbackTx" TEXT,
    "model" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "finishedAt" TIMESTAMP(3),

    CONSTRAINT "Audit_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "Enrollment" (
    "id" TEXT NOT NULL,
    "account" TEXT NOT NULL,
    "agentId" TEXT NOT NULL,
    "owner" TEXT NOT NULL,
    "ownerAccount" TEXT,
    "ledgerTopicId" TEXT NOT NULL,
    "hbarAllowance" TEXT NOT NULL,
    "usdcAllowance" TEXT NOT NULL,
    "feeTxId" TEXT NOT NULL,
    "status" TEXT NOT NULL,
    "lastHeartbeatTs" TEXT,
    "lastRunwayHours" DOUBLE PRECISION,
    "revokedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "Enrollment_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "Case" (
    "id" TEXT NOT NULL,
    "enrollmentId" TEXT NOT NULL,
    "account" TEXT NOT NULL,
    "agentId" TEXT NOT NULL,
    "trigger" TEXT NOT NULL,
    "status" TEXT NOT NULL,
    "estateAccount" TEXT,
    "turnover" JSONB,
    "claimsCloseAt" TIMESTAMP(3),
    "chapter" TEXT,
    "decision" JSONB,
    "auction" JSONB,
    "successorEvm" TEXT,
    "consentTs" TEXT,
    "closeTxId" TEXT,
    "closeResult" JSONB,
    "lastError" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "Case_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "Claim" (
    "id" TEXT NOT NULL,
    "caseId" TEXT NOT NULL,
    "claimant" TEXT NOT NULL,
    "source" TEXT NOT NULL,
    "cls" TEXT,
    "amountAtomic" TEXT NOT NULL,
    "asset" TEXT NOT NULL DEFAULT 'USDC',
    "evidence" JSONB NOT NULL,
    "note" TEXT,
    "feeTxId" TEXT,
    "status" TEXT NOT NULL,
    "ruling" TEXT,
    "allowedAtomic" TEXT,
    "reasons" JSONB,
    "citedTxIds" JSONB,
    "relatedness" INTEGER,
    "docketSeq" INTEGER,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "Claim_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "Payout" (
    "id" TEXT NOT NULL,
    "caseId" TEXT NOT NULL,
    "account" TEXT NOT NULL,
    "role" TEXT NOT NULL,
    "usdcAtomic" TEXT NOT NULL,
    "tinybar" TEXT NOT NULL,
    "batchTxId" TEXT,
    "innerTxId" TEXT,
    "status" TEXT,

    CONSTRAINT "Payout_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "DocketEvent" (
    "id" TEXT NOT NULL,
    "caseId" TEXT NOT NULL,
    "type" TEXT NOT NULL,
    "payload" JSONB NOT NULL,
    "hcsSeq" INTEGER,
    "txId" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "DocketEvent_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "LedgerEntry" (
    "id" TEXT NOT NULL,
    "type" TEXT NOT NULL,
    "category" TEXT NOT NULL,
    "amountAtomic" TEXT NOT NULL,
    "asset" TEXT NOT NULL,
    "usdMicro" TEXT NOT NULL,
    "counterparty" TEXT,
    "txId" TEXT,
    "note" TEXT,
    "hcsSeq" INTEGER,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "LedgerEntry_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "CcaSnapshot" (
    "id" TEXT NOT NULL,
    "caseId" TEXT NOT NULL,
    "auction" TEXT NOT NULL,
    "block" BIGINT NOT NULL,
    "clearingPriceQ96" TEXT NOT NULL,
    "priceMicroUsdc" TEXT NOT NULL,
    "raisedMicroUsdc" TEXT NOT NULL,
    "totalCleared" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "CcaSnapshot_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "ErrorLog" (
    "id" TEXT NOT NULL,
    "errorCode" TEXT NOT NULL,
    "message" TEXT NOT NULL,
    "statusCode" INTEGER NOT NULL,
    "context" TEXT,
    "method" TEXT,
    "path" TEXT,
    "userAgent" TEXT,
    "ip" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "ErrorLog_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "Payment_txId_key" ON "Payment"("txId");

-- CreateIndex
CREATE INDEX "Payment_refType_refId_idx" ON "Payment"("refType", "refId");

-- CreateIndex
CREATE INDEX "Origin_publicKey_idx" ON "Origin"("publicKey");

-- CreateIndex
CREATE INDEX "Origin_creator_idx" ON "Origin"("creator");

-- CreateIndex
CREATE INDEX "Origin_firstFunder_idx" ON "Origin"("firstFunder");

-- CreateIndex
CREATE UNIQUE INDEX "Audit_feeTxId_key" ON "Audit"("feeTxId");

-- CreateIndex
CREATE INDEX "Audit_account_idx" ON "Audit"("account");

-- CreateIndex
CREATE INDEX "Audit_status_createdAt_idx" ON "Audit"("status", "createdAt");

-- CreateIndex
CREATE UNIQUE INDEX "Enrollment_account_key" ON "Enrollment"("account");

-- CreateIndex
CREATE UNIQUE INDEX "Enrollment_feeTxId_key" ON "Enrollment"("feeTxId");

-- CreateIndex
CREATE INDEX "Enrollment_status_idx" ON "Enrollment"("status");

-- CreateIndex
CREATE INDEX "Case_status_idx" ON "Case"("status");

-- CreateIndex
CREATE INDEX "Case_account_idx" ON "Case"("account");

-- CreateIndex
CREATE UNIQUE INDEX "Claim_feeTxId_key" ON "Claim"("feeTxId");

-- CreateIndex
CREATE INDEX "Claim_caseId_idx" ON "Claim"("caseId");

-- CreateIndex
CREATE INDEX "Payout_caseId_idx" ON "Payout"("caseId");

-- CreateIndex
CREATE INDEX "DocketEvent_caseId_createdAt_idx" ON "DocketEvent"("caseId", "createdAt");

-- CreateIndex
CREATE UNIQUE INDEX "LedgerEntry_txId_key" ON "LedgerEntry"("txId");

-- CreateIndex
CREATE INDEX "LedgerEntry_type_createdAt_idx" ON "LedgerEntry"("type", "createdAt");

-- CreateIndex
CREATE INDEX "CcaSnapshot_auction_block_idx" ON "CcaSnapshot"("auction", "block");

-- CreateIndex
CREATE INDEX "ErrorLog_errorCode_idx" ON "ErrorLog"("errorCode");

-- CreateIndex
CREATE INDEX "ErrorLog_createdAt_idx" ON "ErrorLog"("createdAt");

-- AddForeignKey
ALTER TABLE "Claim" ADD CONSTRAINT "Claim_caseId_fkey" FOREIGN KEY ("caseId") REFERENCES "Case"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Payout" ADD CONSTRAINT "Payout_caseId_fkey" FOREIGN KEY ("caseId") REFERENCES "Case"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "DocketEvent" ADD CONSTRAINT "DocketEvent_caseId_fkey" FOREIGN KEY ("caseId") REFERENCES "Case"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
