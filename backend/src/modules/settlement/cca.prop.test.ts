import { describe, expect, test } from 'bun:test';
import fc from 'fast-check';
import { fromUsdMicro, hederaProfile, minutesToBlocks, q96ToUsdMicro, SEPOLIA, tickFor, toUsdMicro } from './cca-chain.ts';
import {
  atomicToQ96,
  buildAuctionParams,
  decodeSteps,
  flatSteps,
  microUsdcToQ96,
  MPS_TOTAL,
  Q96,
  q96ToMicroUsdc,
  requiredRaisedMicro,
  SHARE_UNIT,
  TICK
} from './cca-params.ts';

const RUNS = { numRuns: 300 };
const TRUSTEE = '0x00000000000000000000000000000000000000aa';
const decimalsArb = fc.constantFrom(6, 18);
const microArb = fc.oneof(fc.bigInt(0n, 1_000n), fc.bigInt(0n, 10n ** 12n));

describe('floor snapping', () => {
  test('floor is on the tick grid, at least one tick, and never above the asked price', () => {
    fc.assert(
      fc.property(decimalsArb, fc.bigInt(0n, 10n ** 24n), (decimals, atomic) => {
        const tick = tickFor(decimals);
        const q = atomicToQ96(atomic, tick);
        expect(q % tick).toBe(0n);
        expect(q >= tick).toBe(true);
        if (q > tick) expect(q <= (atomic * Q96) / SHARE_UNIT).toBe(true);
      }),
      RUNS
    );
  });

  test('Sepolia USDC tick matches tickFor(6) and microUsdcToQ96 uses it', () => {
    expect(tickFor(6)).toBe(TICK);
    fc.assert(
      fc.property(microArb, (m) => {
        expect(microUsdcToQ96(m)).toBe(atomicToQ96(m, TICK));
      }),
      RUNS
    );
  });
});

describe('flat steps', () => {
  test('steps sum to MPS_TOTAL over exactly `duration` blocks for any allowed duration', () => {
    fc.assert(
      fc.property(fc.oneof(fc.bigInt(2n, 100n), fc.bigInt(2n, 1_000_000n)), (d) => {
        const steps = decodeSteps(flatSteps(d));
        expect(steps.reduce((s, [mps, blocks]) => s + BigInt(mps) * blocks, 0n)).toBe(MPS_TOTAL);
        expect(steps.reduce((s, [, blocks]) => s + blocks, 0n)).toBe(d);
        for (const [mps] of steps) expect(mps > 0 && mps < 2 ** 24).toBe(true);
      }),
      RUNS
    );
  });

  test('every configurable duration (1..9999 minutes, both chains) builds params with endBlock = start + duration', () => {
    fc.assert(
      fc.property(
        fc.integer({ min: 1, max: 9_999 }),
        fc.constantFrom(SEPOLIA, hederaProfile(30n)),
        fc.bigInt(0n, 10n ** 9n),
        microArb,
        (minutes, profile, head, floor) => {
          const duration = minutesToBlocks(minutes, profile);
          const p = buildAuctionParams({ trustee: TRUSTEE, supply: 100n * SHARE_UNIT, floorMicroPerShare: floor, duration, head });
          expect(p.endBlock).toBe(p.startBlock + duration);
          expect(p.claimBlock).toBe(p.endBlock);
          const steps = decodeSteps(p.auctionStepsData);
          expect(steps.reduce((s, [mps, blocks]) => s + BigInt(mps) * blocks, 0n)).toBe(MPS_TOTAL);
        }
      ),
      RUNS
    );
  });
});

describe('q96 and micro-USD conversions', () => {
  test('a tick-aligned micro-USD price round-trips within 1 unit for 6 and 18 decimals', () => {
    fc.assert(
      fc.property(decimalsArb, fc.bigInt(1n, 10n ** 10n), (decimals, ticks) => {
        const c = { decimals, kind: 'USD_STABLE' as const };
        const micro = ticks * 100n; // 0.0001 per share = 100 micro
        const q = atomicToQ96(fromUsdMicro(micro, c), tickFor(decimals));
        const back = q96ToUsdMicro(q, c, 'ceil');
        expect(back - micro <= 1n && micro - back <= 1n).toBe(true);
        expect(toUsdMicro(fromUsdMicro(micro, c), c)).toBe(micro);
      }),
      RUNS
    );
  });

  test('ceil reads never fall below floor reads and differ by at most one unit', () => {
    fc.assert(
      fc.property(decimalsArb, fc.bigInt(0n, 10n ** 40n), (decimals, q) => {
        const c = { decimals, kind: 'USD_STABLE' as const };
        const lo = q96ToUsdMicro(q, c, 'floor');
        const hi = q96ToUsdMicro(q, c, 'ceil');
        expect(hi - lo >= 0n && hi - lo <= 1n).toBe(true);
        if (decimals === 6) expect(lo).toBe(q96ToMicroUsdc(q));
      }),
      RUNS
    );
  });
});

describe('required raise', () => {
  test('supply x floor in currency units, bracketed by per-share floor and ceil reads', () => {
    fc.assert(
      fc.property(decimalsArb, fc.bigInt(1n, 1_000_000n), fc.bigInt(0n, 10n ** 24n), (decimals, shares, atomic) => {
        const q = atomicToQ96(atomic, tickFor(decimals));
        const r = requiredRaisedMicro(shares * SHARE_UNIT, q);
        expect(r).toBe((shares * SHARE_UNIT * q) / Q96);
        const perFloor = (q * SHARE_UNIT) / Q96;
        const perCeil = (q * SHARE_UNIT + Q96 - 1n) / Q96;
        expect(r >= shares * perFloor && r <= shares * perCeil).toBe(true);
      }),
      RUNS
    );
  });
});
