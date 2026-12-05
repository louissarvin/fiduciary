import { z } from 'zod';

/** `fiduciary.ledger/1` (research/20 section 3.3). Amounts are atomic integer strings in OPEN.asset unless `asset` says otherwise. */
export const LEDGER_MEMO = 'fiduciary.ledger/1';
export const HCS_MAX_BYTES = 1024;

const Account = z.string().regex(/^0\.0\.\d{1,10}$/);
const TokenOrHbar = z.string().regex(/^0\.0\.\d{1,10}$/);
const Atomic = z.string().regex(/^\d{1,30}$/);
const SdkTxId = z.string().regex(/^0\.0\.\d{1,10}@\d{1,19}\.\d{9}$/);
const Count = z.number().int().nonnegative();
const Short = (max: number) => z.string().min(1).max(max);

const Common = { v: z.literal(1), seq: z.number().int().positive(), ts: z.iso.datetime() };

export const LedgerEntry = z.discriminatedUnion('type', [
  z.object({ ...Common, type: z.literal('OPEN'), agent: Account, owner: Account, asset: TokenOrHbar, creditUnitAtomic: Atomic }),
  z.object({
    ...Common,
    type: z.literal('CREDIT_SOLD'),
    customer: Account,
    credits: z.number().int().positive(),
    paidAtomic: Atomic,
    txId: SdkTxId,
    purchaseId: Short(32),
    customerCredits: Count,
    totalCredits: Count,
    asset: TokenOrHbar.optional(),
  }),
  z.object({
    ...Common,
    type: z.literal('CREDIT_USED'),
    customer: Account,
    credits: z.number().int().positive(),
    purchaseId: Short(32),
    jobId: Short(32),
    recognizedAtomic: Atomic,
    customerCredits: Count,
    totalCredits: Count,
  }),
  z.object({ ...Common, type: z.literal('REVENUE'), customer: Account, amountAtomic: Atomic, txId: SdkTxId, jobId: Short(32), asset: TokenOrHbar.optional() }),
  z.object({ ...Common, type: z.literal('PAYABLE'), supplier: Account, invoiceId: Short(32), amountAtomic: Atomic, dueTs: z.iso.datetime(), memo: Short(200) }),
  z.object({ ...Common, type: z.literal('PAYABLE_PAID'), supplier: Account, invoiceId: Short(32), amountAtomic: Atomic, txId: SdkTxId }),
  z.object({ ...Common, type: z.literal('COST'), vendor: Short(64), amountAtomic: Atomic, txId: SdkTxId.optional(), memo: Short(200) }),
  z.object({ ...Common, type: z.literal('EQUITY_IN'), from: Account, amountAtomic: Atomic, txId: SdkTxId }),
  z.object({
    ...Common,
    type: z.literal('HEARTBEAT'),
    usdcAtomic: Atomic,
    hbarTinybars: Atomic,
    prepaidLiabilityAtomic: Atomic,
    payablesAtomic: Atomic,
    burnPerDayAtomic: Atomic,
    runwayHours: z.number().nonnegative(),
  }),
  z.object({ ...Common, type: z.literal('PETITION'), chapter: z.enum(['7', '11', 'auto']), reason: Short(400), runwayHours: z.number().nonnegative() }),
]);

export type LedgerEntry = z.output<typeof LedgerEntry>;
export type EntryType = LedgerEntry['type'];
type Body<T extends EntryType> = Omit<Extract<LedgerEntry, { type: T }>, 'v' | 'seq' | 'ts' | 'type'>;
export type EntryInput = { [T in EntryType]: { type: T } & Body<T> }[EntryType];

/** Builds and validates one message; key order is v, seq, ts, type, fields. Throws if invalid or over 1024 bytes. */
export function buildEntry(input: EntryInput, seq: number, ts: Date = new Date()) {
  const { type, ...fields } = input;
  const entry = LedgerEntry.parse({ v: 1, seq, ts: ts.toISOString(), type, ...fields });
  const text = JSON.stringify(entry);
  const bytes = new TextEncoder().encode(text).length;
  if (bytes >= HCS_MAX_BYTES) throw new Error(`ledger ${type} is ${bytes} B, limit ${HCS_MAX_BYTES - 1}`);
  return { entry, text, bytes };
}
