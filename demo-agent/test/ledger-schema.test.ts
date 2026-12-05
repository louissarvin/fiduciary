import { describe, expect, test } from 'bun:test';
import { buildEntry, HCS_MAX_BYTES, LedgerEntry, type EntryInput } from '../src/ledger-schema.ts';

const A = '0.0.10349677';
const C = '0.0.7101';
const TX = '0.0.7162784@1796290000.000000001';
const longest = (n: number) => 'x'.repeat(n);

const samples: EntryInput[] = [
  { type: 'OPEN', agent: A, owner: '0.0.10349727', asset: '0.0.0', creditUnitAtomic: '192307693' },
  { type: 'CREDIT_SOLD', customer: C, credits: 10, paidAtomic: '1923076930', txId: TX, purchaseId: 'a1b2c3d4e5f60718', customerCredits: 10, totalCredits: 20 },
  { type: 'CREDIT_SOLD', customer: C, credits: 10, paidAtomic: '1000000', txId: TX, purchaseId: 'p2', customerCredits: 20, totalCredits: 30, asset: '0.0.429274' },
  { type: 'CREDIT_USED', customer: C, credits: 1, purchaseId: 'p1', jobId: 'j1', recognizedAtomic: '192307693', customerCredits: 9, totalCredits: 19 },
  { type: 'REVENUE', customer: C, amountAtomic: '96153847', txId: TX, jobId: 'j2' },
  { type: 'PAYABLE', supplier: '0.0.7201', invoiceId: 'quill-inv-1', amountAtomic: '500000000', dueTs: '2026-12-11T00:00:00.000Z', memo: longest(200) },
  { type: 'PAYABLE_PAID', supplier: '0.0.7201', invoiceId: 'quill-inv-1', amountAtomic: '500000000', txId: '0.0.10349677@1796290001.000000002' },
  { type: 'COST', vendor: '0.0.10349727', amountAtomic: '90000000000', txId: TX, memo: longest(200) },
  { type: 'COST', vendor: 'groq', amountAtomic: '0', memo: 'llm' },
  { type: 'EQUITY_IN', from: '0.0.10349727', amountAtomic: '5000000000', txId: TX },
  { type: 'HEARTBEAT', usdcAtomic: '0', hbarTinybars: '99999999999999', prepaidLiabilityAtomic: '2884615395', payablesAtomic: '1200000000', burnPerDayAtomic: '1700000000', runwayHours: 1_000_000 },
  { type: 'PETITION', chapter: 'auto', reason: longest(400), runwayHours: 0 },
];

describe('fiduciary.ledger/1 builders', () => {
  test.each(samples.map((s) => [s.type, s] as const))('%s validates, round-trips and fits one HCS chunk', (_t, input) => {
    const { entry, text, bytes } = buildEntry(input, 7, new Date('2026-12-05T03:10:00.000Z'));
    expect(bytes).toBeLessThan(HCS_MAX_BYTES);
    expect(LedgerEntry.parse(JSON.parse(text))).toEqual(entry);
    expect(Object.keys(JSON.parse(text)).slice(0, 4)).toEqual(['v', 'seq', 'ts', 'type']);
    expect(entry).toMatchObject({ v: 1, seq: 7, ts: '2026-12-05T03:10:00.000Z' });
  });

  test('matches the research/20 example byte for byte', () => {
    const { text } = buildEntry(
      { type: 'CREDIT_SOLD', customer: '0.0.7101', credits: 10, paidAtomic: '1000000', txId: '0.0.7101@1796290000.000000001', purchaseId: 'p1', customerCredits: 10, totalCredits: 10 },
      2,
      new Date('2026-12-05T03:10:00.000Z'),
    );
    expect(text).toBe(
      '{"v":1,"seq":2,"ts":"2026-12-05T03:10:00.000Z","type":"CREDIT_SOLD","customer":"0.0.7101","credits":10,"paidAtomic":"1000000","txId":"0.0.7101@1796290000.000000001","purchaseId":"p1","customerCredits":10,"totalCredits":10}',
    );
  });

  test('rejects bad shapes', () => {
    expect(() => buildEntry({ type: 'REVENUE', customer: C, amountAtomic: '-5', txId: TX, jobId: 'j' }, 1)).toThrow();
    expect(() => buildEntry({ type: 'REVENUE', customer: C, amountAtomic: '5', txId: '0.0.1-1-1', jobId: 'j' }, 1)).toThrow();
    expect(() => buildEntry({ type: 'PETITION', chapter: 'auto', reason: longest(401), runwayHours: 0 }, 1)).toThrow();
    expect(() => buildEntry({ type: 'OPEN', agent: 'alice', owner: A, asset: '0.0.0', creditUnitAtomic: '1' }, 1)).toThrow();
    expect(() => buildEntry({ type: 'OPEN', agent: A, owner: A, asset: '0.0.0', creditUnitAtomic: '1' }, 0)).toThrow();
  });
});
