import { describe, expect, test } from 'bun:test';
import { NoCreditsError, Store } from '../src/store.ts';

const UNIT = '192307693';
const C1 = '0.0.7101';
const C2 = '0.0.7102';
const TX = (n: number) => `0.0.7162784@1796290000.${String(n).padStart(9, '0')}`;
const bodies = (s: Store) => s.pending().map((r) => JSON.parse(r.body) as Record<string, unknown>);

function buy(s: Store, customer: string, key: string, n: number) {
  s.recordPurchase({ payKey: key, customer, credits: 10, asset: '0.0.0', paidAtomic: (BigInt(UNIT) * 10n).toString(), txId: TX(n) });
}

describe('credits accounting', () => {
  test('credits activate only after settlement and are booked as CREDIT_SOLD', () => {
    const s = new Store(':memory:');
    buy(s, C1, 'k1', 1);
    expect(s.creditsOf(C1)).toBe(0);
    expect(() => s.useCredit(C1, UNIT)).toThrow(NoCreditsError);
    const r = s.settlePurchase('k1', '0.0.0');
    expect(r?.purchase.remaining).toBe(10);
    expect(s.creditsOf(C1)).toBe(10);
    expect(s.settlePurchase('k1', '0.0.0')).toBeNull(); // idempotent
    const [sold] = bodies(s);
    expect(sold).toMatchObject({ seq: 1, type: 'CREDIT_SOLD', customer: C1, credits: 10, paidAtomic: '1923076930', txId: TX(1), customerCredits: 10, totalCredits: 10 });
    expect(sold).not.toHaveProperty('asset');
  });

  test('failed settlement never grants credits', () => {
    const s = new Store(':memory:');
    buy(s, C1, 'k1', 1);
    s.failPurchase('k1');
    expect(s.settlePurchase('k1', '0.0.0')).toBeNull();
    expect(s.totalCredits()).toBe(0);
    expect(s.pending()).toHaveLength(0);
  });

  test('use is FIFO across packs, per customer, with running totals and no overdraw', () => {
    const s = new Store(':memory:');
    buy(s, C1, 'k1', 1);
    buy(s, C2, 'k2', 2);
    s.settlePurchase('k1', '0.0.0');
    s.settlePurchase('k2', '0.0.0');
    const first = s.db.query("select id from purchase where pay_key = 'k1'").get() as { id: string };
    for (let i = 0; i < 3; i++) s.useCredit(C1, UNIT);
    s.useCredit(C2, UNIT);
    expect(s.creditsOf(C1)).toBe(7);
    expect(s.creditsOf(C2)).toBe(9);
    expect(s.totalCredits()).toBe(16);
    expect(s.prepaidAtomic(BigInt(UNIT))).toBe(16n * BigInt(UNIT));
    const used = bodies(s).filter((b) => b.type === 'CREDIT_USED');
    expect(used.map((u) => u.customerCredits)).toEqual([9, 8, 7, 9]);
    expect(used.map((u) => u.totalCredits)).toEqual([19, 18, 17, 16]);
    expect(used[0]).toMatchObject({ purchaseId: first.id, recognizedAtomic: UNIT, credits: 1 });
    for (let i = 0; i < 7; i++) s.useCredit(C1, UNIT);
    expect(() => s.useCredit(C1, UNIT)).toThrow(NoCreditsError);
    expect(s.creditsOf(C1)).toBe(0);
  });

  test('seq is gapless and starts at 1 across entry types', () => {
    const s = new Store(':memory:');
    s.enqueue({ type: 'OPEN', agent: '0.0.1001', owner: '0.0.1002', asset: '0.0.0', creditUnitAtomic: UNIT });
    buy(s, C1, 'k1', 1);
    s.settlePurchase('k1', '0.0.0');
    s.recordSale({ payKey: 'k9', customer: C2, asset: '0.0.0', amountAtomic: '96153847', txId: TX(9) });
    s.settleSale('k9', '0.0.0');
    s.addPayable({ supplier: '0.0.7201', invoiceId: 'inv-1', amountAtomic: '500000000', dueTs: '2026-12-11T00:00:00.000Z', memo: 'kigo' });
    s.markPayablePaid('0.0.7201', 'inv-1', '500000000', TX(3));
    expect(bodies(s).map((b) => [b.seq, b.type])).toEqual([
      [1, 'OPEN'],
      [2, 'CREDIT_SOLD'],
      [3, 'REVENUE'],
      [4, 'PAYABLE'],
      [5, 'PAYABLE_PAID'],
    ]);
    s.markSent(1, TX(10), 1);
    expect(s.pending()[0]?.seq).toBe(2);
  });

  test('payables and burn', () => {
    const s = new Store(':memory:');
    s.addPayable({ supplier: '0.0.7201', invoiceId: 'inv-1', amountAtomic: '500000000', dueTs: '2026-12-11T00:00:00.000Z', memo: 'kigo' });
    s.addPayable({ supplier: '0.0.7201', invoiceId: 'inv-2', amountAtomic: '1200000000', dueTs: '2026-12-11T00:00:00.000Z', memo: 'kigo' });
    s.markPayablePaid('0.0.7201', 'inv-1', '500000000', TX(1));
    s.enqueue({ type: 'COST', vendor: '0.0.1002', amountAtomic: '300', txId: TX(2), memo: 'dividend' });
    expect(s.unpaidPayables()).toBe(1_200_000_000n);
    expect(s.burnPerDay()).toBe(1_700_000_300n);
    expect(() => s.addPayable({ supplier: '0.0.7201', invoiceId: 'inv-2', amountAtomic: '1', dueTs: '2026-12-11T00:00:00.000Z', memo: 'dup' })).toThrow();
  });

  test('USDC payments carry their asset on the entry', () => {
    const s = new Store(':memory:');
    s.recordPurchase({ payKey: 'u1', customer: C1, credits: 10, asset: '0.0.429274', paidAtomic: '1000000', txId: TX(1) });
    s.settlePurchase('u1', '0.0.0');
    expect(bodies(s)[0]).toMatchObject({ asset: '0.0.429274', paidAtomic: '1000000' });
  });

  test('a signature can be used once', () => {
    const s = new Store(':memory:');
    expect(s.claimSignature('h')).toBe(true);
    expect(s.claimSignature('h')).toBe(false);
  });
});
