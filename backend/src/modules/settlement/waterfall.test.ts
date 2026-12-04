import { describe, expect, test } from 'bun:test';
import { computeWaterfall, proRata, serializeWaterfall, type WaterfallClaim, type WaterfallInput } from './waterfall.ts';

// Vectors from research/19 section 6.3: fee 500 bps, cap 5 USDC, 50,000 micro-USD per HBAR unless stated.
const base = (over: Partial<WaterfallInput>): WaterfallInput => ({
  estate: { usdcMicro: 0n, tinybar: 0n },
  microUsdPerHbar: 50_000n,
  feeBps: 500n,
  feeCapMicro: 5_000_000n,
  trustee: 'T',
  owner: 'O',
  claims: [],
  ...over
});
const claim = (id: string, cls: WaterfallClaim['cls'], allowedMicro: bigint): WaterfallClaim => ({ id, account: id, cls, allowedMicro });
const byAcct = (r: ReturnType<typeof computeWaterfall>) => Object.fromEntries(r.lines.map((l) => [l.account, l]));
const sums = (r: ReturnType<typeof computeWaterfall>) => ({
  usdc: r.lines.reduce((s, l) => s + l.usdcMicro, 0n),
  tinybar: r.lines.reduce((s, l) => s + l.tinybar, 0n)
});

describe('waterfall vectors', () => {
  test('V1 doc example, rejected claim dropped', () => {
    const r = computeWaterfall(
      base({
        estate: { usdcMicro: 16_000_000n, tinybar: 0n },
        claims: [claim('A', 'CUSTOMER', 4_000_000n), claim('B', 'SUPPLIER', 3_000_000n), claim('C', 'CUSTOMER', 0n)]
      })
    );
    const m = byAcct(r);
    expect(m.T!.usdcMicro).toBe(800_000n);
    expect(m.A!.usdcMicro).toBe(4_000_000n);
    expect(m.B!.usdcMicro).toBe(3_000_000n);
    expect(m.O!.usdcMicro).toBe(8_200_000n);
    expect(m.C).toBeUndefined();
  });

  test('V2 short customer class, largest remainder with id tie-break', () => {
    const r = computeWaterfall(
      base({
        estate: { usdcMicro: 10_000_000n, tinybar: 0n },
        claims: [
          claim('c1', 'CUSTOMER', 4_000_000n),
          claim('c2', 'CUSTOMER', 4_000_000n),
          claim('c3', 'CUSTOMER', 3_000_000n),
          claim('s1', 'SUPPLIER', 2_000_000n)
        ]
      })
    );
    const m = byAcct(r);
    expect(m.T!.usdcMicro).toBe(500_000n);
    expect(m.c1!.usdcMicro).toBe(3_454_546n);
    expect(m.c2!.usdcMicro).toBe(3_454_545n);
    expect(m.c3!.usdcMicro).toBe(2_590_909n);
    expect(m.s1).toBeUndefined();
    expect(m.O).toBeUndefined();
    expect(sums(r).usdc).toBe(10_000_000n);
  });

  test('V3 fee cap', () => {
    const r = computeWaterfall(base({ estate: { usdcMicro: 200_000_000n, tinybar: 0n } }));
    expect(r.feeMicro).toBe(5_000_000n);
    expect(byAcct(r).O!.usdcMicro).toBe(195_000_000n);
  });

  test('V4 USDC first then HBAR', () => {
    const r = computeWaterfall(
      base({
        estate: { usdcMicro: 2_000_000n, tinybar: 10_000_000_000n },
        claims: [claim('cust', 'CUSTOMER', 3_000_000n), claim('sup', 'SUPPLIER', 5_000_000n)]
      })
    );
    const m = byAcct(r);
    expect(r.estateMicro).toBe(7_000_000n);
    expect(m.T!.usdcMicro).toBe(350_000n);
    expect(m.T!.tinybar).toBe(0n);
    expect(m.cust!.usdcMicro).toBe(1_650_000n);
    expect(m.cust!.tinybar).toBe(2_700_000_000n);
    expect(m.sup!.usdMicro).toBe(3_650_000n);
    expect(m.sup!.usdcMicro).toBe(0n);
    expect(m.sup!.tinybar).toBe(7_300_000_000n);
    expect(sums(r)).toEqual({ usdc: 2_000_000n, tinybar: 10_000_000_000n });
  });

  test('V5 odd price, HBAR dust to owner', () => {
    const r = computeWaterfall(
      base({
        estate: { usdcMicro: 1_000_000n, tinybar: 12_345_678_901n },
        microUsdPerHbar: 49_066n,
        claims: [claim('k1', 'CUSTOMER', 2_000_001n), claim('k2', 'CUSTOMER', 3_333_333n)]
      })
    );
    const m = byAcct(r);
    expect(r.estateMicro).toBe(7_057_530n);
    expect(r.feeMicro).toBe(352_876n);
    expect(m.k1!.usdcMicro).toBe(647_124n);
    expect(m.k1!.tinybar).toBe(2_757_259_609n);
    expect(m.k2!.tinybar).toBe(6_793_569_885n);
    expect(m.O!.usdMicro).toBe(1_371_320n);
    expect(m.O!.tinybar).toBe(2_794_849_407n);
    expect(r.hbarDustTinybar).toBe(1_651n);
    expect(sums(r)).toEqual({ usdc: 1_000_000n, tinybar: 12_345_678_901n });
  });

  test('V6 subordinated gets the remainder after suppliers', () => {
    const r = computeWaterfall(
      base({
        estate: { usdcMicro: 6_000_000n, tinybar: 0n },
        claims: [claim('sup', 'SUPPLIER', 5_000_000n), claim('rel', 'SUBORDINATED', 2_000_000n)]
      })
    );
    const m = byAcct(r);
    expect(m.T!.usdcMicro).toBe(300_000n);
    expect(m.sup!.usdcMicro).toBe(5_000_000n);
    expect(m.rel!.usdcMicro).toBe(700_000n);
    expect(m.O).toBeUndefined();
  });

  test('V7 empty estate yields no lines', () => {
    const r = computeWaterfall(base({ claims: [claim('x', 'CUSTOMER', 1_000_000n)] }));
    expect(r.lines).toEqual([]);
  });

  test('V8 proRata tie-break', () => {
    const m = proRata(7n, [
      { id: 'a', weight: 1n },
      { id: 'b', weight: 1n },
      { id: 'c', weight: 1n }
    ]);
    expect([m.get('a'), m.get('b'), m.get('c')]).toEqual([3n, 2n, 2n]);
  });
});

describe('HBAR-only estate (testnet demo: no USDC anywhere)', () => {
  test('HBAR claims valued in micro-USD pay entirely in HBAR and sum exactly', () => {
    const price = 52_340n;
    const toMicro = (tinybar: bigint) => (tinybar * price) / 100_000_000n;
    const r = computeWaterfall(
      base({
        estate: { usdcMicro: 0n, tinybar: 4_000_000_000n },
        microUsdPerHbar: price,
        claims: [claim('cust', 'CUSTOMER', toMicro(1_915_708_820n)), claim('sup', 'SUPPLIER', toMicro(3_000_000_000n))]
      })
    );
    const m = byAcct(r);
    expect(r.lines.every((l) => l.usdcMicro === 0n)).toBe(true);
    expect(m.cust!.usdMicro).toBe(toMicro(1_915_708_820n));
    // Round trip through micro-USD loses at most one micro-USD worth of tinybar.
    expect(1_915_708_820n - m.cust!.tinybar).toBeLessThan(100_000_000n / price + 1n);
    // Estate is short: absolute priority, so conversion dust goes to the most junior paid creditor, never the owner.
    expect(m.O).toBeUndefined();
    expect(r.hbarDustTinybar).toBeGreaterThan(0n);
    expect(m.sup!.tinybar).toBe((m.sup!.usdMicro * 100_000_000n) / price + r.hbarDustTinybar);
    expect(sums(r)).toEqual({ usdc: 0n, tinybar: 4_000_000_000n });
  });

  test('live case shape: customers impaired, supplier unpaid, owner gets nothing', () => {
    const price = 49_000n;
    const toMicro = (tinybar: bigint) => (tinybar * price) / 100_000_000n;
    const r = computeWaterfall(
      base({
        estate: { usdcMicro: 0n, tinybar: 1_448_003_623n },
        microUsdPerHbar: price,
        claims: [claim('c1', 'CUSTOMER', toMicro(1_532_567_056n)), claim('c2', 'CUSTOMER', toMicro(1_340_996_174n)), claim('q', 'SUPPLIER', toMicro(1_200_000_000n))]
      })
    );
    const m = byAcct(r);
    expect(m.O).toBeUndefined();
    expect(m.q).toBeUndefined();
    expect(sums(r).tinybar).toBe(1_448_003_623n);
  });

  test('dust goes to the first short class even when it receives nothing, never over a senior allowance', () => {
    const price = 52_340n;
    // Estate is 1 USD: fee 5% is 0.05, the customer takes exactly the remaining 0.95, the supplier is short with 0 left.
    const r = computeWaterfall(
      base({ estate: { usdcMicro: 0n, tinybar: 1_910_584_639n }, microUsdPerHbar: price, claims: [claim('c', 'CUSTOMER', 950_000n), claim('s', 'SUPPLIER', 500_000n)] })
    );
    const m = byAcct(r);
    expect(r.estateMicro).toBe(1_000_000n);
    expect(m.c!.usdMicro).toBe(950_000n);
    expect(m.c!.tinybar).toBe((950_000n * 100_000_000n) / price);
    expect(m.s!.usdMicro).toBe(0n);
    expect(m.s!.tinybar).toBe(r.hbarDustTinybar);
    expect(m.O).toBeUndefined();
    expect(sums(r).tinybar).toBe(1_910_584_639n);
  });

  test('owner keeps conversion dust when every creditor is paid in full', () => {
    const r = computeWaterfall(base({ estate: { usdcMicro: 0n, tinybar: 1_000_000_007n }, microUsdPerHbar: 52_340n, claims: [claim('c', 'CUSTOMER', 1_000n)] }));
    const m = byAcct(r);
    expect(m.c!.usdMicro).toBe(1_000n);
    expect(m.O!.tinybar).toBeGreaterThan(0n);
    expect(sums(r).tinybar).toBe(1_000_000_007n);
  });
});

describe('waterfall guards', () => {
  test('rejects duplicate ids, negative claims, zero price', () => {
    expect(() => computeWaterfall(base({ claims: [claim('a', 'CUSTOMER', 1n), claim('a', 'SUPPLIER', 1n)] }))).toThrow('duplicate');
    expect(() => computeWaterfall(base({ claims: [claim('a', 'CUSTOMER', -1n)] }))).toThrow('negative');
    expect(() => computeWaterfall(base({ microUsdPerHbar: 0n }))).toThrow('price');
  });

  test('hash is stable and changes with amounts', () => {
    const a = computeWaterfall(base({ estate: { usdcMicro: 1_000_000n, tinybar: 0n } }));
    const b = computeWaterfall(base({ estate: { usdcMicro: 1_000_001n, tinybar: 0n } }));
    expect(serializeWaterfall(a).hash).toBe(serializeWaterfall(a).hash);
    expect(serializeWaterfall(a).hash).not.toBe(serializeWaterfall(b).hash);
  });
});
