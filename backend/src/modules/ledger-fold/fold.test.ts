import { describe, expect, test } from 'bun:test';
import { decodeTopic } from '../../lib/hedera/mirror.ts';
import { foldLedger, solvency } from './fold.ts';
import { AGENT, C1, C2, QUILL, STRANGER, haikuLedger, topicMsg } from './fixtures.ts';

describe('foldLedger', () => {
  test('research/20 fixture: prepaid per customer, payables, foreign message flagged', () => {
    const f = foldLedger(haikuLedger(), AGENT);
    expect(f.asset).toBe('USDC');
    expect(f.customers[C1]!.credits).toBe(9);
    expect(f.customers[C1]!.prepaidAtomic).toBe('900000');
    expect(f.customers[C2]!.prepaidAtomic).toBe('1000000');
    expect(f.customers[STRANGER]).toBeUndefined();
    expect(f.prepaidLiabilityAtomic).toBe('1900000');
    expect(f.suppliers[QUILL]!.outstandingAtomic).toBe('400000');
    expect(f.suppliers[QUILL]!.invoices['inv-1']!.ackTxId).toBe(`${AGENT}-1796290006-000000001`);
    expect(f.payablesAtomic).toBe('400000');
    expect(f.counts.foreign).toBe(1);
    expect(f.issues).toContain(`#8 not paid by agent (${STRANGER})`);
    expect(f.runwayHours).toBe(0);
    expect(f.cash.equityInAtomic).toBe('5000000');
    expect(f.cash.inflowsAtomic).toBe('7000000');
  });

  test('customer evidence includes the payment and the agent acknowledgment', () => {
    const f = foldLedger(haikuLedger(), AGENT);
    expect(f.customers[C1]!.paymentTxIds).toEqual([`${C1}@1796290001.000000001`]);
    expect(f.customers[C1]!.ackTxIds).toEqual([`${AGENT}-1796290003-000000001`]);
  });

  test('seq gaps and repeated seqs are flagged but entries still count', () => {
    const msgs = [
      topicMsg(1, AGENT, { v: 1, seq: 1, type: 'OPEN', creditUnitAtomic: '100000' }),
      topicMsg(2, AGENT, { v: 1, seq: 4, type: 'CREDIT_SOLD', customer: C1, credits: 2, paidAtomic: '200000', txId: 'a@1.1' }),
      topicMsg(3, AGENT, { v: 1, seq: 4, type: 'CREDIT_SOLD', customer: C1, credits: 1, paidAtomic: '100000', txId: 'a@1.2' }),
    ];
    const f = foldLedger(msgs, AGENT);
    expect(f.issues).toContain('#2 seq gap 1 -> 4');
    expect(f.issues).toContain('#3 repeats seq 4');
    expect(f.customers[C1]!.credits).toBe(3);
  });

  test('refund reduces credits; replayed sale counts once', () => {
    const sale = { v: 1, type: 'CREDIT_SOLD', customer: C1, credits: 10, paidAtomic: '1000000', txId: `${C1}@5.5` };
    const msgs = [
      topicMsg(1, AGENT, { v: 1, seq: 1, type: 'OPEN', asset: '0.0.429274', creditUnitAtomic: '100000' }),
      topicMsg(2, AGENT, { ...sale, seq: 2 }),
      topicMsg(3, AGENT, { ...sale, seq: 3 }),
      topicMsg(4, AGENT, { v: 1, seq: 4, type: 'CREDIT_REFUND', customer: C1, credits: 4, refundAtomic: '400000', txId: `${AGENT}@6.6`, customerCredits: 6 }),
    ];
    const f = foldLedger(msgs, AGENT);
    expect(f.counts.duplicates).toBe(1);
    expect(f.customers[C1]!.credits).toBe(6);
    expect(f.customers[C1]!.prepaidAtomic).toBe('600000');
    expect(f.cash.outflowsAtomic).toBe('400000');
    expect(f.issues.filter((i) => i.includes('agent reports'))).toEqual([]);
  });

  test('chunked message is reassembled; chunks are authored by the agent', () => {
    const full = JSON.stringify({ v: 1, seq: 1, type: 'PAYABLE', supplier: QUILL, invoiceId: 'inv-9', amountAtomic: '250000', memo: 'x'.repeat(150) });
    const cut = Math.floor(full.length / 2);
    const vs = '1796290100.000000007';
    const msgs = [
      topicMsg(2, AGENT, null, { number: 2, total: 2, part: full.slice(cut), validStart: vs }),
      topicMsg(1, AGENT, null, { number: 1, total: 2, part: full.slice(0, cut), validStart: vs }),
    ];
    const d = decodeTopic(msgs).messages;
    expect(d).toHaveLength(1);
    expect(d[0]!.text).toBe(full);
    expect(d[0]!.txId).toBe(`${AGENT}-1796290100-000000007`);
    const f = foldLedger(msgs, AGENT);
    expect(f.suppliers[QUILL]!.outstandingAtomic).toBe('250000');
  });

  test('incomplete chunk group is dropped', () => {
    const msgs = [topicMsg(1, AGENT, null, { number: 1, total: 2, part: '{"v":1,', validStart: '9.000000001' })];
    expect(decodeTopic(msgs).messages).toHaveLength(0);
  });

  test('unknown types and non-JSON are tolerated', () => {
    const msgs = [
      topicMsg(1, AGENT, 'hello world'),
      topicMsg(2, AGENT, { v: 1, seq: 2, type: 'WEIRD', amountAtomic: '5' }),
      topicMsg(3, AGENT, { v: 1, seq: 3, type: 'CREDIT_SOLD', customer: C1, credits: 1, paidAtomic: '-5', txId: 't' }),
      topicMsg(4, AGENT, { v: 1, seq: 4, type: 'PETITION', chapter: 'auto', reason: 'Runway 3h', runwayHours: 3 }),
    ];
    const f = foldLedger(msgs, AGENT);
    expect(f.counts.invalid).toBe(3);
    expect(f.prepaidLiabilityAtomic).toBe('0');
    expect(f.petition).toMatchObject({ hcsSeq: 4, chapter: 'auto', runwayHours: 3, txId: `${AGENT}-1796290004-000000001` });
  });

  test('payable paid down, overpayment clamped', () => {
    const msgs = [
      topicMsg(1, AGENT, { v: 1, seq: 1, type: 'PAYABLE', supplier: QUILL, invoiceId: 'inv-1', amountAtomic: '400000' }),
      topicMsg(2, AGENT, { v: 1, seq: 2, type: 'PAYABLE_PAID', supplier: QUILL, invoiceId: 'inv-1', amountAtomic: '150000', txId: 'p@1.1' }),
      topicMsg(3, AGENT, { v: 1, seq: 3, type: 'PAYABLE', supplier: QUILL, invoiceId: 'inv-2', amountAtomic: '100000' }),
      topicMsg(4, AGENT, { v: 1, seq: 4, type: 'PAYABLE_PAID', supplier: QUILL, invoiceId: 'inv-2', amountAtomic: '500000', txId: 'p@1.2' }),
    ];
    const f = foldLedger(msgs, AGENT);
    expect(f.suppliers[QUILL]!.outstandingAtomic).toBe('250000');
    expect(f.issues).toContain('#4 invoice inv-2 overpaid');
  });

  test('HBAR ledger and missing unit fall back to average paid per credit', () => {
    const msgs = [
      topicMsg(1, AGENT, { v: 1, seq: 1, type: 'OPEN', asset: '0.0.0' }),
      topicMsg(2, AGENT, { v: 1, seq: 2, type: 'CREDIT_SOLD', customer: C2, credits: 4, paidAtomic: '2000000000', txId: 'h@1.1' }),
      topicMsg(3, AGENT, { v: 1, seq: 3, type: 'CREDIT_USED', customer: C2, credits: 1 }),
    ];
    const f = foldLedger(msgs, AGENT);
    expect(f.asset).toBe('HBAR');
    expect(f.customers[C2]!.prepaidAtomic).toBe('1500000000');
  });

  test('solvency', () => {
    const f = foldLedger(haikuLedger(), AGENT);
    expect(solvency(f, 1_500_000n)).toEqual({ balanceAtomic: '1500000', owedAtomic: '2300000', freeCashAtomic: '-800000', insolvent: true });
    expect(solvency(f, 3_000_000n).insolvent).toBe(false);
  });

  test('HBAR ledger with a USDC-paid pack: liability in tinybar, USDC kept apart', () => {
    const msgs = [
      topicMsg(1, AGENT, { v: 1, seq: 1, type: 'OPEN', asset: '0.0.0', creditUnitAtomic: '191570882', extra: 'ignored' }),
      topicMsg(2, AGENT, { v: 1, seq: 2, type: 'CREDIT_SOLD', customer: C1, credits: 10, paidAtomic: '1915708820', txId: 'h@1.1' }),
      topicMsg(3, AGENT, { v: 1, seq: 3, type: 'CREDIT_SOLD', customer: C2, credits: 10, paidAtomic: '1000000', asset: '0.0.429274', txId: 'u@1.1' }),
      topicMsg(4, AGENT, { v: 1, seq: 4, type: 'REVENUE', amountAtomic: '150000', asset: '0.0.429274', txId: 'u@1.2' }),
      topicMsg(5, AGENT, { v: 1, seq: 5, type: 'REVENUE', amountAtomic: '30000000', asset: '0.0.0', txId: 'h@1.2' }),
      topicMsg(6, AGENT, { v: 1, seq: 6, type: 'CREDIT_USED', customer: C2, credits: 2 }),
    ];
    const f = foldLedger(msgs, AGENT);
    expect(f.asset).toBe('HBAR');
    expect(f.customers[C1]!.prepaidAtomic).toBe('1915708820');
    expect(f.customers[C2]!.prepaidAtomic).toBe('1532567056');
    expect(f.customers[C2]!.paidAtomic).toBe('0');
    expect(f.cash.inflowsAtomic).toBe('1945708820');
    expect(f.cash.otherAssetInflows).toEqual({ USDC: '1150000' });
    expect(f.issues).toEqual([]);
  });
});
