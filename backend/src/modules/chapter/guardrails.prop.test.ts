import { describe, expect, test } from 'bun:test';
import fc from 'fast-check';
import {
  applyDecisionGuardrails,
  applyRulingGuardrails,
  classCap,
  fallbackRuling,
  provenByCitations,
  ruleChapter,
  type DecisionContext,
  type DecisionDraft,
  type RulingContext,
  type RulingDraft
} from './guardrails.ts';
import { MIN_GOING_CONCERN_MICRO, RELATED_SUBORDINATE_SCORE } from './policy.ts';

const RUNS = { numRuns: 300 };
const CLASSES = ['CUSTOMER', 'SUPPLIER', 'SUBORDINATED'] as const;
const TXS = ['0.0.1-1-1', '0.0.2-2-2', '0.0.3-3-3', '0.0.4-4-4'];

const amount = fc.oneof(fc.bigInt(0n, 1_000n), fc.bigInt(0n, 10n ** 12n));
const junk = fc.oneof(fc.string(), fc.constantFrom('', ' ', '-1', '1e5', '0x10', '1.5', '$1,000.00', 'NaN', '9'.repeat(40), '٣'));
const allowedStr = fc.oneof(amount.map(String), junk);

const ctxArb: fc.Arbitrary<RulingContext> = fc.record({
  claimId: fc.constant('c1'),
  asset: fc.constantFrom('USDC' as const, 'HBAR' as const),
  claimedAtomic: amount,
  customerCapAtomic: amount,
  supplierLedgerCapAtomic: amount,
  relatednessScore: fc.option(fc.integer({ min: 0, max: 100 }), { nil: null }),
  citations: fc.record(Object.fromEntries(TXS.map((t) => [t, fc.boolean()]))) as fc.Arbitrary<Record<string, boolean>>,
  provenAtomic: fc.record(Object.fromEntries(TXS.map((t) => [t, amount]))) as fc.Arbitrary<Record<string, bigint>>
});

const draftArb: fc.Arbitrary<RulingDraft> = fc.record({
  claimId: fc.string(),
  verdict: fc.constantFrom('ACCEPT', 'REDUCE', 'REJECT'),
  allowedAtomic: allowedStr,
  cls: fc.constantFrom(...CLASSES),
  reasons: fc.array(fc.string(), { maxLength: 8 }),
  citedTxIds: fc.array(fc.constantFrom(...TXS), { maxLength: 6 })
});

const verdictOf = (allowed: bigint, claimed: bigint) => (allowed === 0n ? 'REJECT' : allowed < claimed ? 'REDUCE' : 'ACCEPT');

describe('applyRulingGuardrails properties', () => {
  test('allowed never exceeds the claim or either class cap; verdict follows the amount', () => {
    fc.assert(
      fc.property(draftArb, ctxArb, (d, ctx) => {
        const r = applyRulingGuardrails(d, ctx);
        if (!r.ok) return;
        const allowed = BigInt(r.ruling.allowedAtomic);
        const proven = provenByCitations(d.citedTxIds, ctx.provenAtomic);
        expect(allowed >= 0n).toBe(true);
        expect(allowed <= ctx.claimedAtomic).toBe(true);
        expect(allowed <= classCap(d.cls, ctx, proven)).toBe(true);
        expect(allowed <= classCap(r.ruling.cls, ctx, proven)).toBe(true);
        expect(r.ruling.verdict).toBe(verdictOf(allowed, ctx.claimedAtomic));
        if (d.verdict === 'REJECT') expect(allowed).toBe(0n);
        if (ctx.relatednessScore !== null && ctx.relatednessScore >= RELATED_SUBORDINATE_SCORE) expect(r.ruling.cls).toBe('SUBORDINATED');
      }),
      RUNS
    );
  });

  test('any cited tx that is not a valid citation fails the ruling', () => {
    fc.assert(
      fc.property(draftArb, ctxArb, (d, ctx) => {
        const r = applyRulingGuardrails(d, ctx);
        const bad = d.citedTxIds.filter((t) => ctx.citations[t] !== true);
        if (bad.length) expect(r).toEqual({ ok: false, error: 'cited tx ids not found or unrelated', invalidCited: bad });
      }),
      RUNS
    );
  });

  test('junk amounts never throw', () => {
    fc.assert(
      fc.property(draftArb, ctxArb, (d, ctx) => {
        expect(() => applyRulingGuardrails(d, ctx)).not.toThrow();
      }),
      RUNS
    );
  });
});

describe('fallbackRuling properties', () => {
  test('allowed never exceeds the claim or the ledger cap of its class; verdict follows the amount', () => {
    fc.assert(
      fc.property(
        amount,
        amount,
        amount,
        fc.option(fc.integer({ min: 0, max: 100 }), { nil: null }),
        (claimedAtomic, customerCapAtomic, supplierOutstandingAtomic, relatednessScore) => {
          const r = fallbackRuling({ claimId: 'c1', asset: 'HBAR', claimedAtomic, customerCapAtomic, supplierOutstandingAtomic, relatednessScore, ackTxIds: TXS });
          const allowed = BigInt(r.allowedAtomic);
          expect(allowed >= 0n && allowed <= claimedAtomic).toBe(true);
          expect(allowed <= (customerCapAtomic > 0n ? customerCapAtomic : supplierOutstandingAtomic)).toBe(true);
          expect(r.verdict).toBe(verdictOf(allowed, claimedAtomic));
          expect(r.citedTxIds.length <= 5).toBe(true);
        }
      ),
      RUNS
    );
  });
});

const usdToMicro = (s: string) => {
  const [w = '0', f = ''] = s.split('.');
  return BigInt(w) * 1_000_000n + BigInt(f.padEnd(6, '0').slice(0, 6));
};

const decisionCtxArb: fc.Arbitrary<DecisionContext> = fc.record({
  endpointLive: fc.boolean(),
  independentRevenue: fc.boolean(),
  valuation: fc.record({
    liquidationMicro: fc.bigInt(0n, 10n ** 13n),
    goingConcernMicro: fc.oneof(fc.bigInt(0n, 2n * MIN_GOING_CONCERN_MICRO), fc.bigInt(0n, 10n ** 13n))
  })
});

const usdStr = fc.oneof(
  fc.tuple(fc.bigInt(0n, 10n ** 7n), fc.bigInt(0n, 999_999n)).map(([w, f]) => `${w}.${f.toString().padStart(6, '0')}`),
  fc.bigInt(0n, 10n ** 7n).map(String),
  fc.bigInt(1n, 9_999n).map((m) => `0.${m.toString().padStart(6, '0')}`),
  junk
);

const decisionArb: fc.Arbitrary<DecisionDraft> = fc.record({
  chapter: fc.constantFrom('7', '11'),
  liquidationValueUsd: usdStr,
  goingConcernValueUsd: usdStr,
  auctionFloorUsd: usdStr,
  supply: fc.oneof(fc.constant('100'), junk),
  rationale: fc.array(fc.string(), { maxLength: 8 })
});

describe('ruleChapter and applyDecisionGuardrails properties', () => {
  test('chapter 11 exactly when the endpoint is live, revenue is independent and going concern meets the minimum', () => {
    fc.assert(
      fc.property(decisionCtxArb, (ctx) => {
        const all = ctx.endpointLive && ctx.independentRevenue && ctx.valuation.goingConcernMicro >= MIN_GOING_CONCERN_MICRO;
        expect(ruleChapter(ctx).chapter).toBe(all ? '11' : '7');
      }),
      RUNS
    );
  });

  test('floor never exceeds going concern, chapter 7 has no floor, supply is fixed, junk never throws', () => {
    fc.assert(
      fc.property(decisionArb, decisionCtxArb, (d, ctx) => {
        const f = applyDecisionGuardrails(d, ctx);
        expect(f.chapter).toBe(ruleChapter(ctx).chapter);
        expect(f.supply).toBe('100');
        expect(usdToMicro(f.auctionFloorUsd) <= ctx.valuation.goingConcernMicro).toBe(true);
        if (f.chapter === '7') expect(f.auctionFloorUsd).toBe('0');
        expect(f.rationale.length <= 6).toBe(true);
      }),
      RUNS
    );
  });

  // Was a counterexample: ask "0.000001" with going concern 1000000 micro gave floor "0.00"; asks are now rounded to cents first.
  test('chapter 11 floor is always positive', () => {
    fc.assert(
      fc.property(decisionArb, decisionCtxArb, (d, ctx) => {
        const f = applyDecisionGuardrails(d, ctx);
        if (f.chapter === '11') expect(usdToMicro(f.auctionFloorUsd) > 0n).toBe(true);
      }),
      RUNS
    );
  });
});
