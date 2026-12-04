import { describe, expect, test } from 'bun:test';
import type { Leg } from '../audit/books.ts';
import { onChainRunway } from './premortem.ts';

const leg = (dir: 'IN' | 'OUT', usdMicro: string | null): Leg => ({
  ts: '1796380000.000000001', txId: '0.0.5-1796380000-000000001', nonce: 0, txType: 'CRYPTOTRANSFER', asset: '0.0.0', amount: dir === 'IN' ? '1' : '-1', dir,
  counterparties: ['0.0.6'], approvalDebit: false, txPayer: '0.0.5', kind: dir === 'IN' ? 'TRANSFER_IN' : 'TRANSFER_OUT', rail: null, usdMicro,
});
const NOW = 1_800_000_000;
const DAY = 86_400;

describe('on-chain premortem runway', () => {
  test('cash over hourly gross outflow across the window read', () => {
    // $7 out over 7 days = $1/day; $3 cash lasts 72 h. Inflows do not offset burn.
    const r = onChainRunway({ cashUsdMicro: 3_000_000n, legs: [leg('OUT', '4000000'), leg('OUT', '3000000'), leg('IN', '9000000')], fromSec: NOW - 7 * DAY, nowSec: NOW });
    expect(r).toEqual({ runwayHours: 72, outflowUsdMicro: '7000000', inflowUsdMicro: '9000000', windowHours: 168 });
  });
  test('a young account uses its real age, floored at one hour', () => {
    expect(onChainRunway({ cashUsdMicro: 1_000_000n, legs: [leg('OUT', '1000000')], fromSec: NOW - 2 * DAY, nowSec: NOW }).runwayHours).toBe(48);
    expect(onChainRunway({ cashUsdMicro: 1_000_000n, legs: [leg('OUT', '1000000')], fromSec: NOW - 10, nowSec: NOW }).runwayHours).toBe(1);
  });
  test('no outflow means no measurable burn', () => {
    expect(onChainRunway({ cashUsdMicro: 5n, legs: [leg('IN', '1')], fromSec: NOW - DAY, nowSec: NOW }).runwayHours).toBeNull();
  });
  test('empty cash with burn is zero runway; unpriced legs are ignored', () => {
    expect(onChainRunway({ cashUsdMicro: 0n, legs: [leg('OUT', '10'), leg('OUT', null)], fromSec: NOW - DAY, nowSec: NOW })).toMatchObject({ runwayHours: 0, outflowUsdMicro: '10' });
  });
});

describe('premortem replay guard', async () => {
  const { SeenPayments } = await import('./premortem.ts');
  test('a payment key runs the handler once within its validity', () => {
    const s = new SeenPayments(1_000, 10);
    expect([s.claim('a', 0), s.claim('a', 500), s.claim('b', 500)]).toEqual([true, false, true]);
    expect(s.claim('a', 1_001)).toBe(true);
  });
  test('the table stays bounded', () => {
    const s = new SeenPayments(1_000_000, 3);
    for (const k of ['a', 'b', 'c', 'd', 'e']) s.claim(k, 0);
    expect((s as unknown as { seen: Map<string, number> }).seen.size).toBeLessThanOrEqual(3);
    expect(s.claim('e', 1)).toBe(false);
  });
});

describe('premortem ledger topic gate', async () => {
  const { ledgerTopicProblem } = await import('./premortem.ts');
  const topic = { topic_id: '0.0.11726971', memo: 'fiduciary.ledger/1', submit_key: { key: '03db' }, admin_key: null };
  test.each([
    [null, 'LEDGER_NOT_FOUND'],
    [{ ...topic, memo: 'hcs-10 chat' }, 'NOT_A_LEDGER'],
    [{ ...topic, submit_key: null }, 'LEDGER_UNAUTHENTICATED'],
  ] as const)('%p -> %s', (t, code) => expect(ledgerTopicProblem(t)?.code).toBe(code));
  test('a private fiduciary.ledger/1 topic passes', () => expect(ledgerTopicProblem(topic)).toBeNull());
});
