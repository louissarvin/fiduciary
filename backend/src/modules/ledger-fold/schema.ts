import { z } from 'zod';

// fiduciary.ledger/1 (research/20 section 3.3). Unknown keys are stripped, unknown types fail the union.
// Amounts are in OPEN.asset unless a CREDIT_SOLD/REVENUE names its own payment `asset`.
const Atomic = z.string().regex(/^\d{1,30}$/);
const Account = z.string().regex(/^0\.0\.\d{1,10}$/);
const TxId = z.string().max(80);
const Credits = z.number().int().nonnegative().max(1e9);

const base = { v: z.literal(1).optional(), seq: z.number().int().positive().optional(), ts: z.string().max(40).optional() };

export const LedgerMessage = z.discriminatedUnion('type', [
  z.object({ ...base, type: z.literal('OPEN'), agent: Account.optional(), owner: z.string().max(64).optional(), asset: z.string().max(20).optional(), creditUnitAtomic: Atomic.optional() }),
  z.object({ ...base, type: z.literal('CREDIT_SOLD'), customer: Account, credits: Credits, paidAtomic: Atomic, asset: z.string().max(20).optional(), txId: TxId, purchaseId: z.string().max(64).optional(), customerCredits: Credits.optional(), totalCredits: Credits.optional() }),
  z.object({ ...base, type: z.literal('CREDIT_USED'), customer: Account, credits: Credits, purchaseId: z.string().max(64).optional(), jobId: z.string().max(64).optional(), recognizedAtomic: Atomic.optional(), customerCredits: Credits.optional(), totalCredits: Credits.optional() }),
  z.object({ ...base, type: z.literal('CREDIT_REFUND'), customer: Account, credits: Credits, refundAtomic: Atomic, txId: TxId.optional(), customerCredits: Credits.optional(), totalCredits: Credits.optional() }),
  z.object({ ...base, type: z.literal('REVENUE'), customer: Account.optional(), amountAtomic: Atomic, asset: z.string().max(20).optional(), txId: TxId.optional(), jobId: z.string().max(64).optional() }),
  z.object({ ...base, type: z.literal('PAYABLE'), supplier: Account, invoiceId: z.string().min(1).max(64), amountAtomic: Atomic, dueTs: z.string().max(40).optional(), memo: z.string().max(200).optional() }),
  z.object({ ...base, type: z.literal('PAYABLE_PAID'), supplier: Account, invoiceId: z.string().min(1).max(64), amountAtomic: Atomic, txId: TxId.optional() }),
  z.object({ ...base, type: z.literal('COST'), vendor: z.string().max(64).optional(), amountAtomic: Atomic, txId: TxId.optional(), memo: z.string().max(200).optional() }),
  z.object({ ...base, type: z.literal('EQUITY_IN'), from: z.string().max(64).optional(), amountAtomic: Atomic, txId: TxId.optional() }),
  z.object({
    ...base,
    type: z.literal('HEARTBEAT'),
    usdcAtomic: Atomic.optional(),
    hbarTinybars: Atomic.optional(),
    prepaidLiabilityAtomic: Atomic.optional(),
    payablesAtomic: Atomic.optional(),
    burnPerDayAtomic: Atomic.optional(),
    runwayHours: z.number().nonnegative().optional(),
  }),
  z.object({ ...base, type: z.literal('SNAPSHOT') }).loose(),
  z.object({ ...base, type: z.literal('PETITION'), chapter: z.enum(['7', '11', 'auto']).optional(), reason: z.string().max(500).optional(), runwayHours: z.number().optional() }),
]);
export type LedgerMessage = z.infer<typeof LedgerMessage>;
