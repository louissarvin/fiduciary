import { describe, expect, test } from 'bun:test';
import { CaseId, ClaimBody, EnrollBody } from './schemas.ts';

const enroll = { accountId: '0.0.5', agentId: '209', hbarAllowanceTinybars: '100', usdcAllowanceAtomic: '0', ledgerTopicId: '0.0.6' };

describe('chapter request schemas', () => {
  test('malformed numbers are validation errors, never thrown', () => {
    for (const bad of ['abc', '1.5', '-1', '', '1e9', ' 1']) {
      expect(() => ClaimBody.safeParse({ amount: bad, evidenceTxIds: [] })).not.toThrow();
      expect(ClaimBody.safeParse({ amount: bad, evidenceTxIds: [] }).success).toBe(false);
      expect(() => EnrollBody.safeParse({ ...enroll, hbarAllowanceTinybars: bad })).not.toThrow();
      expect(EnrollBody.safeParse({ ...enroll, hbarAllowanceTinybars: bad, usdcAllowanceAtomic: bad }).success).toBe(false);
    }
  });
  test('zero amounts and all-zero allowances are rejected', () => {
    expect(ClaimBody.safeParse({ amount: '0', evidenceTxIds: [] }).success).toBe(false);
    expect(EnrollBody.safeParse({ ...enroll, hbarAllowanceTinybars: '0' }).success).toBe(false);
  });
  test('valid bodies pass', () => {
    expect(ClaimBody.safeParse({ amount: '900000', evidenceTxIds: [], note: 'n' }).success).toBe(true);
    expect(EnrollBody.safeParse(enroll).success).toBe(true);
    expect(EnrollBody.safeParse({ ...enroll, hbarAllowanceTinybars: '0', usdcAllowanceAtomic: '5' }).success).toBe(true);
  });
});

describe('CaseId', () => {
  test('accepts Prisma cuids, rejects paths and account ids', () => {
    expect(CaseId.safeParse('cmx7y63l00005fogq43wn46g2').success).toBe(true);
    for (const s of ['k1', '0.0.12345', '../etc', 'a'.repeat(41), 'cmx7y63l 0005']) expect(CaseId.safeParse(s).success).toBe(false);
  });
});
