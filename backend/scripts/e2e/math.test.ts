import { describe, expect, test } from 'bun:test';
import { bidSize, blockedPath, fmtUsd, goingConcern, lastJson, mirrorTxId, parseBid, parseTimeouts, salesTo, tunnelUrl, usdcToMicro } from './math.ts';

describe('goingConcern', () => {
  const exclude = new Set(['0.0.10349659', '0.0.10349667']);
  test('arm\'s-length payers minus costs, Fiduciary operators excluded', () => {
    const g = goingConcern(
      {
        figures: { costsUsdMicro: '300000' },
        payers: [
          { account: '0.0.1', class: 'ARMS_LENGTH', usdMicro: '900000' },
          { account: '0.0.2', class: 'ARMS_LENGTH', usdMicro: 600000 },
          { account: '0.0.3', class: 'RELATED', usdMicro: '5000000' },
          { account: '0.0.10349659', class: 'ARMS_LENGTH', usdMicro: '50000' },
        ],
      },
      exclude,
    );
    expect(g).toEqual({ armsLengthMicro: 1_500_000n, costsMicro: 300_000n, independentPayers: 2, goingConcernMicro: 1_200_000n });
  });
  test('zero when costs exceed revenue or nobody is independent', () => {
    expect(goingConcern({ figures: { costsUsdMicro: '2000000' }, payers: [{ account: '0.0.1', class: 'ARMS_LENGTH', usdMicro: '1000000' }] }, exclude).goingConcernMicro).toBe(0n);
    expect(goingConcern({ figures: {}, payers: [{ account: '0.0.1', class: 'SUSPECT', usdMicro: '9000000' }] }, exclude).goingConcernMicro).toBe(0n);
  });
  test('falls back to audit figures without a payer list', () => {
    expect(goingConcern({ figures: { armsLengthRevenueUsdMicro: '2500000', independentPayers: 3, costsUsdMicro: '500000' } }, exclude).goingConcernMicro).toBe(2_000_000n);
  });
});

describe('bidSize', () => {
  test('amount from the total floor, max price above the floor per share', () => {
    expect(bidSize('0.025000', 100, { share: 0.8, price: 1.5 })).toEqual({ amountUsdc: '2.000000', maxPerShareUsdc: '0.037500' });
    expect(bidSize('0.025000', 100, { share: 0.6, price: 1.25 })).toEqual({ amountUsdc: '1.500000', maxPerShareUsdc: '0.031300' });
  });
  test('rounds amount up to cents and price up to the 0.0001 tick', () => {
    expect(bidSize('0.012345', 100, { share: 0.7, price: 1.1 })).toEqual({ amountUsdc: '0.870000', maxPerShareUsdc: '0.013600' });
  });
  test('never below the MinBidHook minimum', () => {
    expect(bidSize('0.016000', 100, { share: 0.6, price: 1.25 }, 1_000_000n).amountUsdc).toBe('1.000000');
    expect(bidSize('0.016000', 100, { share: 0.8, price: 1.5 }, 1_000_000n).amountUsdc).toBe('1.280000');
  });
  test('two default bids cover the required raise', () => {
    const floorTotal = usdcToMicro('0.0333') * 100n;
    const a = usdcToMicro(bidSize('0.0333', 100, { share: 0.8, price: 1.5 }).amountUsdc);
    const b = usdcToMicro(bidSize('0.0333', 100, { share: 0.6, price: 1.25 }).amountUsdc);
    expect(a + b).toBeGreaterThan(floorTotal);
  });
  test('rejects specs that would not beat the floor', () => {
    expect(() => bidSize('0.02', 100, { share: 0.5, price: 1 })).toThrow('bad bid spec');
    expect(() => bidSize('0', 100, { share: 0.5, price: 1.5 })).toThrow('floor must be positive');
  });
});

describe('parsers', () => {
  test('mirrorTxId', () => {
    expect(mirrorTxId('0.0.11726966@1796379737.300223975')).toBe('0.0.11726966-1796379737-300223975');
    expect(mirrorTxId('0.0.1-2-3')).toBe('0.0.1-2-3');
  });
  test('lastJson takes the final object, pretty or single-line', () => {
    expect(lastJson('log line\n{"a":1}\nmore {"b":{"c":2}}\n')).toEqual({ b: { c: 2 } });
    expect(lastJson('noise\n{\n "claimant": "0.0.1",\n "settle": {\n  "transaction": "t"\n }\n}\n')).toEqual({ claimant: '0.0.1', settle: { transaction: 't' } });
    expect(lastJson('nothing here')).toBeNull();
  });
  test('tunnelUrl finds the quick tunnel hostname', () => {
    expect(tunnelUrl('INF |  https://quiet-river-1a2b.trycloudflare.com  |')).toBe('https://quiet-river-1a2b.trycloudflare.com');
    expect(tunnelUrl('INF Requesting new quick Tunnel')).toBeNull();
  });
  test('salesTo counts only successful buyer-to-desk transfers', () => {
    const t = (result: string, transfers: [string, number][]) => ({ transaction_id: 'x', result, transfers: transfers.map(([account, amount]) => ({ account, amount })) });
    const txs = [t('SUCCESS', [['0.0.9', -100], ['0.0.5', 100]]), t('SUCCESS', [['0.0.9', -100], ['0.0.6', 100]]), t('INSUFFICIENT_PAYER_BALANCE', [['0.0.9', -1], ['0.0.5', 1]]), t('SUCCESS', [['0.0.5', -10], ['0.0.9', 10]])];
    expect(salesTo(txs, '0.0.9', '0.0.5')).toBe(1);
  });
  test('timeouts and bid specs', () => {
    expect(parseTimeouts('fundBuyers=180, demand=60')).toEqual({ fundBuyers: 180 * 60_000, demand: 60 * 60_000 });
    expect(() => parseTimeouts('demand=0')).toThrow();
    expect(parseBid('0.9,2', { share: 1, price: 1.1 })).toEqual({ share: 0.9, price: 2 });
    expect(parseBid(undefined, { share: 1, price: 1.1 })).toEqual({ share: 1, price: 1.1 });
  });
  test('fmtUsd', () => {
    expect(fmtUsd(1_234_567n)).toBe('$1.23');
    expect(fmtUsd(-50_000n)).toBe('-$0.05');
  });
});

describe('blockedPath', () => {
  test('blocks /admin in any spelling', () => {
    for (const p of ['/admin/spend-down', '//admin/x', '/ADMIN/x', '/%61dmin/x', '/%2Fadmin/x', '/%E0%A4%A']) expect(blockedPath(p)).toBe(true);
  });
  test('lets the public routes through', () => {
    for (const p of ['/haiku', '/health', '/books', '/credits/0.0.1', '/haiku/credit']) expect(blockedPath(p)).toBe(false);
  });
});
