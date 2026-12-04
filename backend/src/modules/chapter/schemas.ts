import { z } from 'zod';

export const AccountId = z.string().regex(/^0\.0\.\d{1,10}$/);
// Prisma cuid ids.
export const CaseId = z.string().regex(/^[a-z0-9]{8,40}$/i);
export const CaseIdParams = z.object({ id: CaseId });

// Zod 4 still runs refinements after a failed regex check, so BigInt must never see unchecked input.
const DIGITS = /^\d{1,30}$/;
const positive = (s: string) => DIGITS.test(s) && BigInt(s) > 0n;

export const EnrollBody = z
  .object({
    accountId: AccountId,
    agentId: z.string().regex(/^\d{1,30}$/),
    hbarAllowanceTinybars: z.string().regex(/^\d{1,20}$/),
    usdcAllowanceAtomic: z.string().regex(/^\d{1,20}$/),
    ledgerTopicId: AccountId,
  })
  .refine((b) => positive(b.hbarAllowanceTinybars) || positive(b.usdcAllowanceAtomic), { message: 'at least one allowance must be positive' });

export const ClaimBody = z.object({
  amount: z.string().regex(DIGITS).refine(positive, 'amount must be positive'),
  evidenceTxIds: z.array(z.string().max(80)).max(10),
  note: z.string().max(500).optional(),
});
