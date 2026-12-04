-- AlterTable
ALTER TABLE "Case" ADD COLUMN     "triggerDetail" JSONB;

-- AlterTable
ALTER TABLE "Claim" ADD COLUMN     "attempts" INTEGER NOT NULL DEFAULT 0,
ADD COLUMN     "model" TEXT,
ADD COLUMN     "reasoning" TEXT;
