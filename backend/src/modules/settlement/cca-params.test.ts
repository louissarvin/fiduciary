import { describe, expect, test } from 'bun:test';
import { decodeAbiParameters } from 'viem';
import {
  AUCTION_PARAMS_ABI,
  CCA,
  MPS_TOTAL,
  TICK,
  buildAuctionParams,
  caseIdToBytes32,
  decodeSteps,
  deferralRisk,
  encodeAuctionConfig,
  exitHints,
  flatSteps,
  floorPerShareMicro,
  hookConfig,
  largestHolder,
  microUsdcToQ96,
  pickWinner,
  requiredRaisedMicro,
  startBlockStale,
  q96ToMicroUsdc,
  usdToMicro,
  type CheckpointLink
} from './cca-params.ts';

describe('Q96 price conversion (research/25 section 3.2 table)', () => {
  // Floor of the tick reads 99; research/25 lists 100 because it rounds to nearest.
  const table: [bigint, bigint, bigint][] = [
    [100n, 7_922_816_251_426n, 99n],
    [250_000n, 19_807_040_628_565_000n, 249_999n],
    [500_000n, 39_614_081_257_130_000n, 499_999n],
    [1_000_000n, 79_228_162_514_260_000n, 999_999n]
  ];
  for (const [micro, q96, back] of table) {
    test(`${micro} micro-USDC`, () => {
      expect(microUsdcToQ96(micro)).toBe(q96);
      expect(microUsdcToQ96(micro) % TICK).toBe(0n);
      expect(q96ToMicroUsdc(q96)).toBe(back);
      expect(q96ToMicroUsdc(q96, 'ceil')).toBe(micro);
    });
  }

  test('tick is floor(2^96 / 1e16)', () => expect(TICK).toBe(7_922_816_251_426n));
  test('floor below one tick clamps to one tick', () => {
    expect(microUsdcToQ96(0n)).toBe(TICK);
    expect(microUsdcToQ96(99n)).toBe(TICK);
  });
});

describe('step packing', () => {
  test('flat 300 blocks matches the Solidity encoding', () => {
    expect(flatSteps(300n)).toBe('0x008235000000012b0082990000000001');
  });
  for (const d of [2n, 50n, 60n, 299n, 300n, 900n, 7_200n]) {
    test(`duration ${d} sums to 1e7 mps over ${d} blocks`, () => {
      const steps = decodeSteps(flatSteps(d));
      expect(steps.length).toBe(2);
      expect(steps.reduce((s, [mps, blocks]) => s + BigInt(mps) * blocks, 0n)).toBe(MPS_TOTAL);
      expect(steps.reduce((s, [, blocks]) => s + blocks, 0n)).toBe(d);
      for (const [mps, blocks] of steps) {
        expect(mps).toBeLessThan(2 ** 24);
        expect(blocks).toBeGreaterThan(0n);
      }
    });
  }
  test('rejects duration below 2', () => expect(() => flatSteps(1n)).toThrow());
});

describe('auction params', () => {
  const trustee = '0xdba5784e44747be4fa87605526733861711160cd' as const;
  test('config round-trips and follows the script rules', () => {
    const p = buildAuctionParams({ trustee, supply: 100n * 10n ** 18n, floorMicroPerShare: 500_000n, duration: 50n, head: 1_000n });
    expect(p.startBlock).toBe(1_005n);
    expect(p.endBlock).toBe(1_055n);
    expect(p.claimBlock).toBe(p.endBlock);
    expect(p.currency).toBe(CCA.usdc);
    expect(p.fundsRecipient).toBe(trustee);
    // Full supply at the snapped floor: 50 USDC less tick-snap dust.
    expect(p.requiredCurrencyRaised).toBe(49_999_999n);
    const [decoded] = decodeAbiParameters(AUCTION_PARAMS_ABI, encodeAuctionConfig(p));
    expect(decoded.floorPrice).toBe(39_614_081_257_130_000n);
    expect(decoded.auctionStepsData).toBe(p.auctionStepsData);
  });

  test('USD parsing and per-share floor', () => {
    expect(usdToMicro('50')).toBe(50_000_000n);
    expect(usdToMicro('0.5')).toBe(500_000n);
    expect(usdToMicro('12.3456789')).toBe(12_345_678n);
    expect(() => usdToMicro('-1')).toThrow();
    expect(floorPerShareMicro('50.00', 100n)).toBe(500_000n);
  });

  test('case id fits bytes32', () => {
    expect(caseIdToBytes32('cmabc123').length).toBe(66);
    expect(() => caseIdToBytes32('x'.repeat(33))).toThrow();
  });
});

describe('settlement helpers', () => {
  test('largest holder sums by owner, ties to earliest bid', () => {
    const a = '0x000000000000000000000000000000000000000a' as const;
    const b = '0x000000000000000000000000000000000000000b' as const;
    expect(largestHolder([])).toBeNull();
    expect(largestHolder([{ id: 0n, owner: a, tokensFilled: 0n }])).toBeNull();
    expect(
      largestHolder([
        { id: 0n, owner: a, tokensFilled: 30n },
        { id: 1n, owner: b, tokensFilled: 50n },
        { id: 2n, owner: a, tokensFilled: 25n }
      ])
    ).toEqual({ owner: a, tokens: 55n });
    expect(
      largestHolder([
        { id: 0n, owner: b, tokensFilled: 10n },
        { id: 1n, owner: a, tokensFilled: 10n }
      ])?.owner
    ).toBe(b);
  });

  test('winner needs a graduated auction and a strict majority of supply, summed per owner', () => {
    const a = '0x000000000000000000000000000000000000000a' as const;
    const b = '0x000000000000000000000000000000000000000b' as const;
    const fills = [
      { id: 0n, owner: a, tokensFilled: 30n },
      { id: 1n, owner: b, tokensFilled: 45n },
      { id: 2n, owner: a, tokensFilled: 25n }
    ];
    expect(pickWinner({ graduated: true, fills, totalSupply: 100n }).winner).toEqual({ owner: a, tokens: 55n });
    const plurality = pickWinner({ graduated: true, fills: fills.slice(0, 2), totalSupply: 100n });
    expect(plurality.winner).toBeNull();
    expect(plurality.largest?.owner).toBe(b);
    expect(plurality.reason).toContain('majority');
    expect(pickWinner({ graduated: true, fills: [{ id: 0n, owner: a, tokensFilled: 50n }], totalSupply: 100n }).winner).toBeNull();
    const failed = pickWinner({ graduated: false, fills, totalSupply: 100n });
    expect(failed.winner).toBeNull();
    expect(failed.reason).toContain('required raise');
    expect(pickWinner({ graduated: true, fills: [], totalSupply: 100n }).reason).toBe('no filled bids');
  });

  test('required raise is full supply at the snapped floor, in micro-USDC', () => {
    const floor = microUsdcToQ96(500_000n);
    expect(requiredRaisedMicro(100n * 10n ** 18n, floor)).toBe(49_999_999n);
    expect(requiredRaisedMicro(10n ** 18n, microUsdcToQ96(1_000_000n))).toBe(999_999n);
    expect(() => requiredRaisedMicro(2n ** 128n, 2n ** 96n)).toThrow();
  });

  test('a saved startBlock is stale within the safety margin', () => {
    expect(startBlockStale(100n, 105n)).toBe(false);
    expect(startBlockStale(102n, 105n)).toBe(true);
    expect(startBlockStale(200n, 105n)).toBe(true);
  });

  test('exit hints walk the checkpoint list', async () => {
    const MAX = 2n ** 64n - 1n;
    const cps = new Map<bigint, CheckpointLink>([
      [10n, { clearingPrice: 5n, next: 12n }],
      [12n, { clearingPrice: 6n, next: 15n }],
      [15n, { clearingPrice: 8n, next: MAX }]
    ]);
    const read = async (b: bigint) => cps.get(b)!;
    expect(await exitHints(read, { startBlock: 10n, maxPrice: 7n })).toEqual({ lastFull: 12n, outbid: 15n });
    expect(await exitHints(read, { startBlock: 10n, maxPrice: 8n })).toEqual({ lastFull: 12n, outbid: 0n });
    expect(await exitHints(read, { startBlock: 12n, maxPrice: 6n })).toEqual({ lastFull: 0n, outbid: 15n });
  });
});

describe('validation hook', () => {
  const trustee = '0xdba5784e44747be4fa87605526733861711160cd' as const;
  const hook = '0xe01459f2305524b7ea95DE5Ba910EdD43C882953' as const;
  const base = { trustee, supply: 100n * 10n ** 18n, floorMicroPerShare: 500_000n, duration: 50n, head: 1_000n };
  const ZERO = '0x0000000000000000000000000000000000000000';

  test('unset env keeps no hook', () => {
    expect(hookConfig({})).toEqual({ hook: ZERO, minBidMicro: null });
    expect(hookConfig({ CCA_VALIDATION_HOOK: '', CCA_MIN_BID_MICRO: '' })).toEqual({ hook: ZERO, minBidMicro: null });
    expect(buildAuctionParams(base).validationHook).toBe(ZERO);
  });

  test('reads hook and minimum', () => {
    expect(hookConfig({ CCA_VALIDATION_HOOK: hook, CCA_MIN_BID_MICRO: '1000000' })).toEqual({ hook, minBidMicro: 1_000_000n });
    expect(hookConfig({ CCA_VALIDATION_HOOK: hook })).toEqual({ hook, minBidMicro: null });
  });

  test('rejects bad env', () => {
    expect(() => hookConfig({ CCA_VALIDATION_HOOK: '0x1234' })).toThrow();
    expect(() => hookConfig({ CCA_VALIDATION_HOOK: hook, CCA_MIN_BID_MICRO: '-1' })).toThrow();
    expect(() => hookConfig({ CCA_VALIDATION_HOOK: hook, CCA_MIN_BID_MICRO: '1.5' })).toThrow();
    expect(() => hookConfig({ CCA_MIN_BID_MICRO: '1000000' })).toThrow();
  });

  test('hook lands in the encoded config at the validationHook slot', () => {
    const p = buildAuctionParams({ ...base, validationHook: hook });
    const cfg = encodeAuctionConfig(p);
    const [decoded] = decodeAbiParameters(AUCTION_PARAMS_ABI, cfg);
    expect(decoded.validationHook).toBe(hook);
    // Head tuple word 8 (after the dynamic-tuple offset word): currency..tickSpacing, then validationHook.
    expect(`0x${cfg.slice(2 + 64 * 8 + 24, 2 + 64 * 9)}`.toLowerCase()).toBe(hook.toLowerCase());
    // Only the hook word differs from a hookless config.
    const plain = encodeAuctionConfig(buildAuctionParams(base));
    expect(plain.length).toBe(cfg.length);
    expect(cfg.toLowerCase().replace(hook.slice(2).toLowerCase(), '0'.repeat(40))).toBe(plain.toLowerCase());
  });
});

describe('deferred exits', () => {
  const W = '0x00000000000000000000000000000000000000a1' as const;
  const X = '0x00000000000000000000000000000000000000b2' as const;
  const Y = '0x00000000000000000000000000000000000000c3' as const;
  const f = (id: bigint, owner: `0x${string}`, tokensFilled: bigint) => ({ id, owner, tokensFilled });

  test('a failed auction or no deferral never blocks', () => {
    expect(deferralRisk({ graduated: false, fills: [], totalSupply: 100n, deferredOwners: [X] })).toBeNull();
    expect(deferralRisk({ graduated: true, fills: [f(0n, W, 10n)], totalSupply: 100n, deferredOwners: [] })).toBeNull();
  });

  test('a known majority holder stays the winner whoever is deferred, including itself', () => {
    const fills = [f(0n, W, 51n), f(1n, Y, 9n)];
    expect(deferralRisk({ graduated: true, fills, totalSupply: 100n, deferredOwners: [X] })).toBeNull();
    expect(deferralRisk({ graduated: true, fills, totalSupply: 100n, deferredOwners: [W] })).toBeNull();
  });

  test('without a majority, blocks when a deferred owner could reach one with the unfilled remainder', () => {
    // Known 30 + 30, so up to 40 unaccounted; X alone could reach 40 + 0 (not > 50) but Y could reach 30 + 40.
    const fills = [f(0n, W, 30n), f(1n, Y, 30n)];
    expect(deferralRisk({ graduated: true, fills, totalSupply: 100n, deferredOwners: [X] })).toBeNull();
    expect(deferralRisk({ graduated: true, fills, totalSupply: 100n, deferredOwners: [Y.toUpperCase().replace('0X', '0x') as `0x${string}`] })).toContain(Y);
  });

  test('reaching exactly half is not a majority; one token more is', () => {
    expect(deferralRisk({ graduated: true, fills: [f(0n, Y, 50n)], totalSupply: 100n, deferredOwners: [X] })).toBeNull();
    expect(deferralRisk({ graduated: true, fills: [f(0n, Y, 49n)], totalSupply: 100n, deferredOwners: [X] })).toContain('majority');
  });
});
