import { describe, expect, test } from 'bun:test';
import { estateDistribution, pinEstate, type EstateBalances } from './close.ts';
import { consentRequestEstate } from './state.ts';
import { serializeWaterfall, type WaterfallClaim } from './waterfall.ts';

// Re-audit finding: 1 tinybar sent to the estate after consent changed the waterfall hash and forced a re-request.

const claims: WaterfallClaim[] = [
  { id: 'c1', account: '0.0.11716752', cls: 'CUSTOMER', allowedMicro: 3_000_000n },
  { id: 'c2', account: '0.0.11716768', cls: 'SUPPLIER', allowedMicro: 12_000_000n }
];
const hashOf = (estate: EstateBalances) =>
  serializeWaterfall(
    estateDistribution({
      tinybarTotal: estate.tinybar,
      usdcMicro: estate.usdcMicro,
      floatCfg: 100_000_000n,
      topupTinybar: 0n,
      microUsdPerHbar: 250_000n,
      trustee: '0.0.10349667',
      owner: '0.0.10349727',
      claims
    }).result
  ).hash;

describe('consented estate is pinned', () => {
  const pinned = { tinybar: 2_000_000_000n, usdcMicro: 1_000_000n };

  test('PoC: without pinning, one tinybar of dust changes the hash', () => {
    expect(hashOf({ ...pinned, tinybar: 2_000_000_001n })).not.toBe(hashOf(pinned));
  });

  test('dust deposits after consent keep the consented hash and stay as surplus', () => {
    for (const live of [
      { tinybar: 2_000_000_001n, usdcMicro: 1_000_000n },
      { tinybar: 2_000_000_000n, usdcMicro: 1_000_001n },
      { tinybar: 9_000_000_000n, usdcMicro: 5_000_000n }
    ]) {
      const { used, surplus } = pinEstate(live, pinned);
      expect(hashOf(used)).toBe(hashOf(pinned));
      expect(used.tinybar + surplus.tinybar).toBe(live.tinybar);
      expect(used.usdcMicro + surplus.usdcMicro).toBe(live.usdcMicro);
    }
  });

  test('a shortfall in either asset re-values from live balances', () => {
    const lowHbar = { tinybar: 1_999_999_999n, usdcMicro: 5_000_000n };
    expect(pinEstate(lowHbar, pinned)).toEqual({ used: lowHbar, surplus: { tinybar: 0n, usdcMicro: 0n } });
    expect(hashOf(pinEstate(lowHbar, pinned).used)).not.toBe(hashOf(pinned));
    const lowUsdc = { tinybar: 3_000_000_000n, usdcMicro: 999_999n };
    expect(pinEstate(lowUsdc, pinned).used).toEqual(lowUsdc);
  });

  test('requests without pinned balances use live balances (back-compat)', () => {
    const live = { tinybar: 2_000_000_001n, usdcMicro: 1n };
    expect(pinEstate(live, null).used).toEqual(live);
    expect(consentRequestEstate({ waterfallHash: 'a'.repeat(64), microUsdPerHbar: '250000' })).toBeNull();
    expect(consentRequestEstate({ estateTinybar: '2000000000', estateUsdcMicro: '1000000' })).toEqual(pinned);
    expect(consentRequestEstate({ estateTinybar: '-1', estateUsdcMicro: '0' })).toBeNull();
  });
});
