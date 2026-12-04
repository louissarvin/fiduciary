import { describe, expect, test } from 'bun:test';
import { applyDecisionGuardrails, applyRulingGuardrails, classCap, fallbackRuling, fmtAtomic, provenByCitations, ruleChapter, type DecisionDraft, type RulingContext, type RulingDraft } from './guardrails.ts';

const TX = '0.0.7101-1796290001-000000001';
const TX2 = '0.0.7101-1796290002-000000002';
const ctx: RulingContext = { claimId: 'c1', asset: 'USDC', claimedAtomic: 900_000n, customerCapAtomic: 900_000n, supplierLedgerCapAtomic: 0n, relatednessScore: 5, citations: { [TX]: true, [TX2]: true, bad: false }, provenAtomic: {} };
const draft = (p: Partial<RulingDraft>): RulingDraft => ({ claimId: 'c1', verdict: 'ACCEPT', allowedAtomic: '900000', cls: 'CUSTOMER', reasons: ['r'], citedTxIds: [TX], ...p });

describe('applyRulingGuardrails', () => {
  const table: [string, Partial<RulingDraft>, Partial<RulingContext>, { verdict: string; cls: string; allowed: string; overrides: number }][] = [
    ['clean accept', {}, {}, { verdict: 'ACCEPT', cls: 'CUSTOMER', allowed: '900000', overrides: 0 }],
    ['allowed above claimed is capped', { allowedAtomic: '5000000' }, {}, { verdict: 'ACCEPT', cls: 'CUSTOMER', allowed: '900000', overrides: 1 }],
    ['customer capped at folded prepaid', { allowedAtomic: '900000' }, { customerCapAtomic: 400_000n }, { verdict: 'REDUCE', cls: 'CUSTOMER', allowed: '400000', overrides: 2 }],
    ['supplier is not capped by prepaid', { cls: 'SUPPLIER' }, { customerCapAtomic: 0n, supplierLedgerCapAtomic: 900_000n }, { verdict: 'ACCEPT', cls: 'SUPPLIER', allowed: '900000', overrides: 0 }],
    ['related party forced subordinated', { cls: 'SUPPLIER' }, { relatednessScore: 80, supplierLedgerCapAtomic: 900_000n }, { verdict: 'ACCEPT', cls: 'SUBORDINATED', allowed: '900000', overrides: 1 }],
    ['relatedness 79 stays', { cls: 'SUPPLIER' }, { relatednessScore: 79, supplierLedgerCapAtomic: 900_000n }, { verdict: 'ACCEPT', cls: 'SUPPLIER', allowed: '900000', overrides: 0 }],
    ['unknown supplier with no proof gets nothing', { cls: 'SUPPLIER' }, { customerCapAtomic: 0n }, { verdict: 'REJECT', cls: 'SUPPLIER', allowed: '0', overrides: 2 }],
    ['supplier capped at ledger payables', { cls: 'SUPPLIER' }, { supplierLedgerCapAtomic: 300_000n }, { verdict: 'REDUCE', cls: 'SUPPLIER', allowed: '300000', overrides: 2 }],
    ['supplier above ledger needs cited proof', { cls: 'SUPPLIER', citedTxIds: [] }, { supplierLedgerCapAtomic: 300_000n, provenAtomic: { [TX]: 500_000n } }, { verdict: 'REDUCE', cls: 'SUPPLIER', allowed: '300000', overrides: 2 }],
    ['cited transfer adds to ledger payables', { cls: 'SUPPLIER' }, { supplierLedgerCapAtomic: 300_000n, provenAtomic: { [TX]: 500_000n } }, { verdict: 'REDUCE', cls: 'SUPPLIER', allowed: '800000', overrides: 2 }],
    ['citing the same transfer twice counts once', { cls: 'SUPPLIER', citedTxIds: [TX, TX] }, { provenAtomic: { [TX]: 500_000n } }, { verdict: 'REDUCE', cls: 'SUPPLIER', allowed: '500000', overrides: 2 }],
    ['two cited transfers add up', { cls: 'SUPPLIER', citedTxIds: [TX, TX2] }, { provenAtomic: { [TX]: 500_000n, [TX2]: 400_000n } }, { verdict: 'ACCEPT', cls: 'SUPPLIER', allowed: '900000', overrides: 0 }],
    ['model cannot escape caps by choosing subordinated', { cls: 'SUBORDINATED' }, { customerCapAtomic: 100_000n, supplierLedgerCapAtomic: 200_000n }, { verdict: 'REDUCE', cls: 'SUBORDINATED', allowed: '200000', overrides: 2 }],
    ['forced subordination keeps the customer cap', {}, { relatednessScore: 95, customerCapAtomic: 100_000n }, { verdict: 'REDUCE', cls: 'SUBORDINATED', allowed: '100000', overrides: 3 }],
    ['reject zeroes amount', { verdict: 'REJECT', allowedAtomic: '900000' }, {}, { verdict: 'REJECT', cls: 'CUSTOMER', allowed: '0', overrides: 0 }],
    ['reject with junk amount is fine', { verdict: 'REJECT', allowedAtomic: 'n/a' }, {}, { verdict: 'REJECT', cls: 'CUSTOMER', allowed: '0', overrides: 0 }],
    ['accept with lower amount becomes reduce', { allowedAtomic: '100' }, {}, { verdict: 'REDUCE', cls: 'CUSTOMER', allowed: '100', overrides: 1 }],
    ['reduce to full amount becomes accept', { verdict: 'REDUCE', allowedAtomic: '900000' }, {}, { verdict: 'ACCEPT', cls: 'CUSTOMER', allowed: '900000', overrides: 1 }],
    ['customer with no prepaid gets nothing', {}, { customerCapAtomic: 0n }, { verdict: 'REJECT', cls: 'CUSTOMER', allowed: '0', overrides: 2 }],
    ['no citations is allowed', { citedTxIds: [] }, {}, { verdict: 'ACCEPT', cls: 'CUSTOMER', allowed: '900000', overrides: 0 }],
  ];
  for (const [name, d, c, want] of table) {
    test(name, () => {
      const r = applyRulingGuardrails(draft(d), { ...ctx, ...c });
      if (!r.ok) throw new Error(r.error);
      expect(r.ruling.verdict).toBe(want.verdict as never);
      expect(r.ruling.cls).toBe(want.cls as never);
      expect(r.ruling.allowedAtomic).toBe(want.allowed);
      expect(r.ruling.overrides).toHaveLength(want.overrides);
    });
  }

  test('unknown or unrelated citation fails for retry', () => {
    const r = applyRulingGuardrails(draft({ citedTxIds: [TX, 'bad', 'missing'] }), ctx);
    expect(r).toEqual({ ok: false, error: 'cited tx ids not found or unrelated', invalidCited: ['bad', 'missing'] });
  });
  test('non-integer allowed fails', () => {
    for (const a of ['0.9', '-5', '1e6', '']) expect(applyRulingGuardrails(draft({ allowedAtomic: a }), ctx).ok).toBe(false);
  });
  test('claim id comes from context, not the model', () => {
    const r = applyRulingGuardrails(draft({ claimId: 'other' }), ctx);
    expect(r.ok && r.ruling.claimId).toBe('c1');
  });
});

describe('caps', () => {
  test('proven value counts distinct cited transfers only', () => {
    expect(provenByCitations([TX, TX, 'x'], { [TX]: 5n, [TX2]: 7n })).toBe(5n);
  });
  test('class cap per class', () => {
    const c = { customerCapAtomic: 10n, supplierLedgerCapAtomic: 3n };
    expect([classCap('CUSTOMER', c, 4n), classCap('SUPPLIER', c, 4n), classCap('SUBORDINATED', c, 4n), classCap('SUBORDINATED', c, 20n)]).toEqual([10n, 7n, 10n, 23n]);
  });
});

describe('applyDecisionGuardrails', () => {
  const d: DecisionDraft = { chapter: '11', liquidationValueUsd: '1.20', goingConcernValueUsd: '$40', auctionFloorUsd: '25.5', supply: '100', rationale: ['a'] };
  const live = { endpointLive: true, independentRevenue: true, valuation: { liquidationMicro: 1_200_000n, goingConcernMicro: 40_000_000n } };
  test('chapter 11 keeps a model floor at or below the going concern; values come from code', () => {
    const r = applyDecisionGuardrails({ ...d, liquidationValueUsd: '99', goingConcernValueUsd: '999' }, live);
    expect(r).toMatchObject({ chapter: '11', auctionFloorUsd: '25.50', goingConcernValueUsd: '40.00', liquidationValueUsd: '1.20', supply: '100', overrides: [] });
  });
  test('floor above the going concern is clamped to it', () => {
    const r = applyDecisionGuardrails({ ...d, auctionFloorUsd: '55' }, live);
    expect(r.auctionFloorUsd).toBe('40.00');
    expect(r.overrides).toHaveLength(1);
  });
  test('rule overrides a model that picks 7 when the sale only adds proceeds (live case shape)', () => {
    const r = applyDecisionGuardrails({ ...d, chapter: '7', auctionFloorUsd: '0' }, { ...live, valuation: { liquidationMicro: 710_000n, goingConcernMicro: 1_730_000n } });
    expect(r.chapter).toBe('11');
    expect(r.auctionFloorUsd).toBe('1.73');
    expect(r.overrides[0]).toContain('chapter 7 -> 11');
  });
  test('dead endpoint forces chapter 7 and clears floor', () => {
    const r = applyDecisionGuardrails(d, { ...live, endpointLive: false });
    expect(r.chapter).toBe('7');
    expect(r.auctionFloorUsd).toBe('0');
    expect(r.overrides).toHaveLength(2);
  });
  test('no independent revenue forces chapter 7', () => {
    expect(applyDecisionGuardrails(d, { ...live, independentRevenue: false }).chapter).toBe('7');
  });
  test('going concern under the auction minimum liquidates', () => {
    const r = applyDecisionGuardrails(d, { ...live, valuation: { liquidationMicro: 0n, goingConcernMicro: 999_999n } });
    expect(r.chapter).toBe('7');
    expect(ruleChapter({ ...live, valuation: { liquidationMicro: 0n, goingConcernMicro: 1_000_000n } }).chapter).toBe('11');
  });
  test('supply fixed and junk floor replaced by the going concern', () => {
    const r = applyDecisionGuardrails({ ...d, supply: '1000', auctionFloorUsd: 'about ten' }, live);
    expect(r.supply).toBe('100');
    expect(r.auctionFloorUsd).toBe('40.00');
    expect(r.overrides).toHaveLength(3);
  });
});

describe('fallbackRuling', () => {
  const base = { claimId: 'c', asset: 'HBAR' as const, claimedAtomic: 1_000n, customerCapAtomic: 0n, supplierOutstandingAtomic: 0n, relatednessScore: 0, ackTxIds: ['a'] };
  test.each([
    ['customer within prepaid', { customerCapAtomic: 1_000n }, 'ACCEPT', 'CUSTOMER', '1000'],
    ['customer over prepaid', { customerCapAtomic: 600n }, 'REDUCE', 'CUSTOMER', '600'],
    ['supplier over invoice', { supplierOutstandingAtomic: 400n }, 'REDUCE', 'SUPPLIER', '400'],
    ['unknown claimant', {}, 'REJECT', 'SUPPLIER', '0'],
    ['related supplier subordinated', { supplierOutstandingAtomic: 5_000n, relatednessScore: 90 }, 'ACCEPT', 'SUBORDINATED', '1000'],
  ] as const)('%s', (_n, patch, verdict, cls, allowed) => {
    const r = fallbackRuling({ ...base, ...patch });
    expect([r.verdict, r.cls, r.allowedAtomic]).toEqual([verdict, cls, allowed]);
  });

  test('public reason states whole units with the symbol, never raw atomic', () => {
    expect(fallbackRuling({ ...base, claimedAtomic: 2_000_000_000n, supplierOutstandingAtomic: 1_200_000_000n }).reasons[0]).toBe('Debtor ledger acknowledges 12 HBAR of unpaid invoices');
    expect(fallbackRuling({ ...base, asset: 'USDC', customerCapAtomic: 1_500_000n }).reasons[0]).toBe('Debtor ledger shows 1.5 USDC of unused prepaid credit');
  });
});

describe('fmtAtomic', () => {
  test.each([
    [1_200_000_000n, 'HBAR', '12 HBAR'],
    [1n, 'HBAR', '0.00000001 HBAR'],
    [0n, 'USDC', '0 USDC'],
    [1_234_567n, 'USDC', '1.234567 USDC'],
  ] as const)('%p %s', (a, asset, want) => expect(fmtAtomic(a, asset)).toBe(want));

  test('guardrail overrides shown with the claim use whole units', () => {
    const r = applyRulingGuardrails(draft({ allowedAtomic: '5000000' }), { ...ctx, customerCapAtomic: 400_000n });
    if (!r.ok) throw new Error(r.error);
    expect(r.ruling.overrides.slice(0, 2)).toEqual(['allowed capped at claimed 0.9 USDC', 'allowed capped at 0.4 USDC (folded prepaid)']);
  });
});
