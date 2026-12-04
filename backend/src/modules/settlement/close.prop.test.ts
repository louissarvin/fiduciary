import { describe, expect, test } from 'bun:test';
import fc from 'fast-check';
import { estateDistribution, pinEstate } from './close.ts';
import { CLASS_ORDER, serializeWaterfall, type WaterfallClaim } from './waterfall.ts';

const RUNS = { numRuns: 200 };

const balancesArb = fc.record({ tinybar: fc.bigInt(0n, 100_000_000_000n), usdcMicro: fc.bigInt(0n, 2_000_000_000n) });
const claimsArb: fc.Arbitrary<WaterfallClaim[]> = fc
  .uniqueArray(fc.record({ id: fc.stringMatching(/^c[0-9]{1,3}$/), cls: fc.constantFrom(...CLASS_ORDER), allowedMicro: fc.bigInt(0n, 500_000_000n) }), {
    selector: (c) => c.id,
    maxLength: 6
  })
  .map((cs) => cs.map((c) => ({ ...c, account: `a-${c.id}` })));

const distArb = fc.record({
  tinybarTotal: fc.bigInt(0n, 100_000_000_000n),
  usdcMicro: fc.bigInt(0n, 2_000_000_000n),
  floatCfg: fc.bigInt(0n, 500_000_000n),
  topupTinybar: fc.bigInt(0n, 10_000_000n),
  microUsdPerHbar: fc.bigInt(1n, 10_000_000n),
  trustee: fc.constant('T'),
  owner: fc.constant('O'),
  claims: claimsArb
});

const sum = (xs: bigint[]) => xs.reduce((a, b) => a + b, 0n);

describe('estateDistribution properties', () => {
  test('float is min(balance, config) and owed lines pay out exactly the balance plus top-up', () => {
    fc.assert(
      fc.property(distArb, (x) => {
        const d = estateDistribution(x);
        expect(d.float).toBe(x.tinybarTotal < x.floatCfg ? x.tinybarTotal : x.floatCfg);
        expect(sum(d.owed.map((l) => l.tinybar))).toBe(x.tinybarTotal + x.topupTinybar);
        expect(sum(d.owed.map((l) => l.usdcMicro))).toBe(x.usdcMicro);
        for (const l of d.owed) expect(l.tinybar >= 0n && l.usdcMicro >= 0n).toBe(true);
      }),
      RUNS
    );
  });
});

describe('pinEstate properties', () => {
  test('used never exceeds live and used + surplus equals live', () => {
    fc.assert(
      fc.property(balancesArb, fc.option(balancesArb, { nil: null }), (live, pinned) => {
        const { used, surplus } = pinEstate(live, pinned);
        expect(used.tinybar <= live.tinybar && used.usdcMicro <= live.usdcMicro).toBe(true);
        expect(surplus.tinybar >= 0n && surplus.usdcMicro >= 0n).toBe(true);
        expect(used.tinybar + surplus.tinybar).toBe(live.tinybar);
        expect(used.usdcMicro + surplus.usdcMicro).toBe(live.usdcMicro);
      }),
      RUNS
    );
  });

  test('dust added after the pin keeps the pinned balances and the waterfall hash', () => {
    fc.assert(
      fc.property(balancesArb, fc.bigInt(0n, 1_000_000n), fc.bigInt(0n, 1_000_000n), fc.bigInt(1n, 10_000_000n), claimsArb, (pinned, dTiny, dUsdc, price, claims) => {
        const live = { tinybar: pinned.tinybar + dTiny, usdcMicro: pinned.usdcMicro + dUsdc };
        const { used, surplus } = pinEstate(live, pinned);
        expect(used).toEqual(pinned);
        expect(surplus).toEqual({ tinybar: dTiny, usdcMicro: dUsdc });
        const hash = (b: typeof pinned) =>
          serializeWaterfall(
            estateDistribution({ tinybarTotal: b.tinybar, usdcMicro: b.usdcMicro, floatCfg: 100_000_000n, topupTinybar: 0n, microUsdPerHbar: price, trustee: 'T', owner: 'O', claims }).result
          ).hash;
        expect(hash(used)).toBe(hash(pinned));
      }),
      RUNS
    );
  });

  test('a shortfall in either asset falls back to live balances with no surplus', () => {
    fc.assert(
      fc.property(balancesArb, balancesArb, (live, pinned) => {
        fc.pre(live.tinybar < pinned.tinybar || live.usdcMicro < pinned.usdcMicro);
        expect(pinEstate(live, pinned)).toEqual({ used: live, surplus: { tinybar: 0n, usdcMicro: 0n } });
      }),
      RUNS
    );
  });
});
