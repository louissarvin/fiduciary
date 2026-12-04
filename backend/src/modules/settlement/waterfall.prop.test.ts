import { describe, expect, test } from 'bun:test';
import fc from 'fast-check';
import { CLASS_ORDER, computeWaterfall, proRata, serializeWaterfall, type WaterfallInput } from './waterfall.ts';

const RUNS = { numRuns: 300 };

const claimsArb = fc.uniqueArray(
  fc.record({
    id: fc.stringMatching(/^c[0-9a-f]{1,4}$/),
    cls: fc.constantFrom(...CLASS_ORDER),
    allowedMicro: fc.oneof(fc.bigInt(0n, 1_000n), fc.bigInt(0n, 500_000_000n))
  }),
  { selector: (c) => c.id, maxLength: 8 }
);

const inputArb: fc.Arbitrary<WaterfallInput> = fc.record({
  estate: fc.record({
    usdcMicro: fc.oneof(fc.bigInt(0n, 100n), fc.bigInt(0n, 2_000_000_000n)),
    tinybar: fc.oneof(fc.bigInt(0n, 100n), fc.bigInt(0n, 100_000_000_000n))
  }),
  microUsdPerHbar: fc.oneof(fc.bigInt(1n, 10n), fc.bigInt(1n, 10_000_000n)),
  feeBps: fc.bigInt(0n, 10_000n),
  feeCapMicro: fc.oneof(fc.constant(0n), fc.bigInt(0n, 200_000_000n)),
  trustee: fc.constant('T'),
  owner: fc.constant('O'),
  claims: claimsArb.map((cs) => cs.map((c) => ({ ...c, account: `a-${c.id}` })))
});

const sum = (xs: bigint[]) => xs.reduce((a, b) => a + b, 0n);

describe('computeWaterfall properties', () => {
  test('payouts sum exactly to the estate per asset and no line is negative', () => {
    fc.assert(
      fc.property(inputArb, (x) => {
        const r = computeWaterfall(x);
        expect(sum(r.lines.map((l) => l.usdcMicro))).toBe(x.estate.usdcMicro);
        expect(sum(r.lines.map((l) => l.tinybar))).toBe(x.estate.tinybar);
        expect(sum(r.lines.map((l) => l.usdMicro))).toBe(r.estateMicro);
        for (const l of r.lines) {
          expect(l.usdMicro >= 0n && l.usdcMicro >= 0n && l.tinybar >= 0n).toBe(true);
        }
      }),
      RUNS
    );
  });

  test('fee never exceeds the cap, the bps share or the estate', () => {
    fc.assert(
      fc.property(inputArb, (x) => {
        const r = computeWaterfall(x);
        expect(r.feeMicro <= x.feeCapMicro).toBe(true);
        expect(r.feeMicro <= (r.estateMicro * x.feeBps) / 10_000n).toBe(true);
        expect(r.feeMicro <= r.estateMicro).toBe(true);
      }),
      RUNS
    );
  });

  test('strict priority: a class is paid only when every senior class is paid in full', () => {
    fc.assert(
      fc.property(inputArb, (x) => {
        const r = computeWaterfall(x);
        const paid = (cls: string) => sum(r.lines.filter((l) => l.role === cls).map((l) => l.usdMicro));
        const owed = (cls: string) => sum(x.claims.filter((c) => c.cls === cls).map((c) => c.allowedMicro));
        CLASS_ORDER.forEach((cls, i) => {
          expect(paid(cls) <= owed(cls)).toBe(true);
          if (paid(cls) > 0n) for (const senior of CLASS_ORDER.slice(0, i)) expect(paid(senior)).toBe(owed(senior));
        });
        for (const c of x.claims) {
          const line = r.lines.find((l) => l.claimId === c.id);
          expect((line?.usdMicro ?? 0n) <= c.allowedMicro).toBe(true);
        }
      }),
      RUNS
    );
  });

  test('owner gets value (USD, USDC or dust) only when every creditor is paid in full', () => {
    fc.assert(
      fc.property(inputArb, (x) => {
        const r = computeWaterfall(x);
        const owner = r.lines.find((l) => l.role === 'OWNER');
        if (!owner || (owner.usdMicro === 0n && owner.usdcMicro === 0n && owner.tinybar === 0n)) return;
        for (const c of x.claims) {
          if (c.allowedMicro === 0n) continue;
          expect(r.lines.find((l) => l.claimId === c.id)?.usdMicro).toBe(c.allowedMicro);
        }
      }),
      RUNS
    );
  });

  test('deterministic: same input gives the same result and hash, regardless of claim order', () => {
    fc.assert(
      fc.property(inputArb, (x) => {
        const a = serializeWaterfall(computeWaterfall(x));
        const b = serializeWaterfall(computeWaterfall({ ...x, claims: [...x.claims].reverse() }));
        expect(b.json).toEqual(a.json);
        expect(b.hash).toBe(a.hash);
      }),
      RUNS
    );
  });
});

const itemsArb = fc.uniqueArray(fc.record({ id: fc.stringMatching(/^[a-z]{1,3}$/), weight: fc.bigInt(0n, 1_000_000n) }), {
  selector: (i) => i.id,
  minLength: 1,
  maxLength: 10
});

describe('proRata properties', () => {
  test('shares sum to the amount (or all zero when total weight is zero) and none is negative', () => {
    fc.assert(
      fc.property(fc.bigInt(0n, 10_000_000_000n), itemsArb, (amount, items) => {
        const out = proRata(amount, items);
        const total = sum(items.map((i) => i.weight));
        expect(sum([...out.values()])).toBe(total === 0n ? 0n : amount);
        for (const v of out.values()) expect(v >= 0n).toBe(true);
        for (const i of items) if (i.weight === 0n) expect(out.get(i.id)).toBe(0n);
      }),
      RUNS
    );
  });

  test('monotone in weight: a heavier item never gets less than a lighter one', () => {
    fc.assert(
      fc.property(fc.bigInt(0n, 10_000_000_000n), itemsArb, (amount, items) => {
        const out = proRata(amount, items);
        for (const a of items) for (const b of items) if (a.weight > b.weight) expect(out.get(a.id)! >= out.get(b.id)!).toBe(true);
      }),
      RUNS
    );
  });

  test('each share is within one unit of the exact proportion', () => {
    fc.assert(
      fc.property(fc.bigInt(0n, 10_000_000_000n), itemsArb, (amount, items) => {
        const total = sum(items.map((i) => i.weight));
        fc.pre(total > 0n);
        const out = proRata(amount, items);
        for (const i of items) {
          const floor = (amount * i.weight) / total;
          expect(out.get(i.id)! - floor >= 0n && out.get(i.id)! - floor <= 1n).toBe(true);
        }
      }),
      RUNS
    );
  });

  test('order of items does not change the split', () => {
    fc.assert(
      fc.property(fc.bigInt(0n, 10_000_000_000n), itemsArb, (amount, items) => {
        expect(proRata(amount, [...items].reverse())).toEqual(proRata(amount, items));
      }),
      RUNS
    );
  });
});
