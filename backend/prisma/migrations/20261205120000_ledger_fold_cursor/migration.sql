-- Additive only: new table for resumable ledger folds; no existing table is altered.
-- CreateTable
CREATE TABLE "LedgerFoldCursor" (
    "topicId" TEXT NOT NULL,
    "agent" TEXT NOT NULL,
    "version" INTEGER NOT NULL,
    "lastTs" TEXT NOT NULL,
    "state" JSONB NOT NULL,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "LedgerFoldCursor_pkey" PRIMARY KEY ("topicId","agent")
);
