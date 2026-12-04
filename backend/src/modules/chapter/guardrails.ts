import { z } from 'zod';
import { MIN_GOING_CONCERN_MICRO, RELATED_SUBORDINATE_SCORE } from './policy.ts';

// Strict-output schemas (spec 05). No optional keys: Groq strict mode needs every key required.
export const RulingSchema = z.object({
  claimId: z.string(),
  verdict: z.enum(['ACCEPT', 'REDUCE', 'REJECT']),
  allowedAtomic: z.string(),
  cls: z.enum(['CUSTOMER', 'SUPPLIER', 'SUBORDINATED']),
  reasons: z.array(z.string()),
  citedTxIds: z.array(z.string()),
});
export type RulingDraft = z.infer<typeof RulingSchema>;

export const DecisionSchema = z.object({
  chapter: z.enum(['7', '11']),
  liquidationValueUsd: z.string(),
  goingConcernValueUsd: z.string(),
  auctionFloorUsd: z.string(),
  supply: z.string(),
  rationale: z.array(z.string()),
});
export type DecisionDraft = z.infer<typeof DecisionSchema>;

export type Verdict = RulingDraft['verdict'];
export type ClaimClass = RulingDraft['cls'];

export type LedgerAsset = 'USDC' | 'HBAR';

/** Atomic units as whole units with the symbol for public text: 1200000000 HBAR atomic -> "12 HBAR". */
export function fmtAtomic(atomic: bigint, asset: LedgerAsset) {
  const unit = asset === 'HBAR' ? 100_000_000n : 1_000_000n;
  const frac = (atomic % unit).toString().padStart(asset === 'HBAR' ? 8 : 6, '0').replace(/0+$/, '');
  return `${atomic / unit}${frac ? `.${frac}` : ''} ${asset}`;
}

export type RulingContext = {
  claimId: string;
  asset: LedgerAsset;
  claimedAtomic: bigint;
  /** Folded prepaid for this claimant minus what other claims of theirs already got. */
  customerCapAtomic: bigint;
  /** Ledger-acknowledged unpaid invoices for this claimant minus what other claims of theirs already got. */
  supplierLedgerCapAtomic: bigint;
  relatednessScore: number | null;
  /** citedTxId -> exists on mirror and involves claimant or agent. */
  citations: Record<string, boolean>;
  /** citedTxId -> value the claimant itself paid the debtor in the ledger asset (not a recorded purchase). */
  provenAtomic: Record<string, bigint>;
};

const min = (a: bigint, b: bigint) => (a < b ? a : b);
const max = (a: bigint, b: bigint) => (a > b ? a : b);

/** On-chain value proven by the distinct cited transfers; uncited value never counts. */
export const provenByCitations = (cited: string[], proven: Record<string, bigint>) => [...new Set(cited)].reduce((s, t) => s + (proven[t] ?? 0n), 0n);

/**
 * Ceiling per class: customers get unused prepaid, suppliers ledger payables plus cited proven value,
 * subordinated the larger of the two. Nothing the ledger or a citation does not back is ever allowed.
 */
export function classCap(cls: ClaimClass, ctx: Pick<RulingContext, 'customerCapAtomic' | 'supplierLedgerCapAtomic'>, provenAtomic: bigint) {
  const supplier = ctx.supplierLedgerCapAtomic + provenAtomic;
  return cls === 'CUSTOMER' ? ctx.customerCapAtomic : cls === 'SUPPLIER' ? supplier : max(ctx.customerCapAtomic, supplier);
}

export type FinalRuling = {
  claimId: string;
  verdict: Verdict;
  cls: ClaimClass;
  allowedAtomic: string;
  reasons: string[];
  citedTxIds: string[];
  overrides: string[];
};

export type GuardrailResult = { ok: true; ruling: FinalRuling } | { ok: false; error: string; invalidCited: string[] };

const ATOMIC = /^\d{1,30}$/;

/** Code-enforced limits the model cannot override (spec 05). Invalid citations fail so the caller retries. */
export function applyRulingGuardrails(d: RulingDraft, ctx: RulingContext): GuardrailResult {
  const invalidCited = d.citedTxIds.filter((t) => ctx.citations[t] !== true);
  if (invalidCited.length) return { ok: false, error: 'cited tx ids not found or unrelated', invalidCited };
  if (d.verdict !== 'REJECT' && !ATOMIC.test(d.allowedAtomic)) return { ok: false, error: `allowedAtomic not an atomic integer: ${d.allowedAtomic.slice(0, 40)}`, invalidCited: [] };

  const overrides: string[] = [];
  let cls = d.cls;
  if (ctx.relatednessScore !== null && ctx.relatednessScore >= RELATED_SUBORDINATE_SCORE && cls !== 'SUBORDINATED') {
    overrides.push(`class ${cls} -> SUBORDINATED (relatedness ${ctx.relatednessScore})`);
    cls = 'SUBORDINATED';
  }

  let allowed = d.verdict === 'REJECT' ? 0n : BigInt(d.allowedAtomic);
  if (allowed > ctx.claimedAtomic) {
    overrides.push(`allowed capped at claimed ${fmtAtomic(ctx.claimedAtomic, ctx.asset)}`);
    allowed = ctx.claimedAtomic;
  }
  // Cap by the model's class so a forced SUBORDINATED keeps the ceiling it was argued under.
  const cap = classCap(d.cls, ctx, provenByCitations(d.citedTxIds, ctx.provenAtomic));
  if (allowed > cap) {
    overrides.push(`allowed capped at ${fmtAtomic(cap, ctx.asset)} (${d.cls === 'CUSTOMER' ? 'folded prepaid' : 'ledger payables plus cited transfers'})`);
    allowed = cap;
  }

  // Verdict follows the amount, never the other way round.
  const verdict: Verdict = allowed === 0n ? 'REJECT' : allowed < ctx.claimedAtomic ? 'REDUCE' : 'ACCEPT';
  if (verdict !== d.verdict) overrides.push(`verdict ${d.verdict} -> ${verdict}`);

  return {
    ok: true,
    ruling: {
      claimId: ctx.claimId,
      verdict,
      cls,
      allowedAtomic: allowed.toString(),
      reasons: d.reasons.slice(0, 6).map((r) => r.slice(0, 400)),
      citedTxIds: [...new Set(d.citedTxIds)].slice(0, 10),
      overrides,
    },
  };
}

/** Values computed in code from the estate and the audit; the model explains them, it does not set them. */
export type Valuation = { liquidationMicro: bigint; goingConcernMicro: bigint };
export type DecisionContext = { endpointLive: boolean; independentRevenue: boolean; valuation: Valuation };

const microToUsd = (m: bigint) => `${m / 1_000_000n}.${((m % 1_000_000n) / 10_000n).toString().padStart(2, '0')}`;
const usdToMicro = (s: string) => {
  const [w = '0', f = ''] = s.split('.');
  return BigInt(w) * 1_000_000n + BigInt(f.padEnd(6, '0').slice(0, 6));
};

/** Chapter by rule: a sale only adds proceeds on top of the estate cash, so any live, independent going concern worth an auction beats liquidation. */
export function ruleChapter(ctx: DecisionContext): { chapter: '7' | '11'; reason: string } {
  if (!ctx.endpointLive) return { chapter: '7', reason: 'endpoint not live' };
  if (!ctx.independentRevenue) return { chapter: '7', reason: 'no independent revenue' };
  if (ctx.valuation.goingConcernMicro < MIN_GOING_CONCERN_MICRO) return { chapter: '7', reason: `going concern ${microToUsd(ctx.valuation.goingConcernMicro)} below ${microToUsd(MIN_GOING_CONCERN_MICRO)}` };
  return { chapter: '11', reason: 'live endpoint, independent revenue, going concern above the auction minimum' };
}
export type FinalDecision = DecisionDraft & { overrides: string[] };

const USD = /^\d{1,12}(\.\d{1,6})?$/;
const usd = (s: string, field: string, overrides: string[]) => {
  const t = s.trim().replace(/^\$/, '').replace(/,/g, '');
  if (USD.test(t)) return t;
  overrides.push(`${field} "${s.slice(0, 20)}" invalid -> 0`);
  return '0';
};

/** Chapter and values come from code; the model's floor is kept only if it is positive and not above the going concern. Supply is fixed at 100 shares. */
export function applyDecisionGuardrails(d: DecisionDraft, ctx: DecisionContext): FinalDecision {
  const overrides: string[] = [];
  const rule = ruleChapter(ctx);
  if (d.chapter !== rule.chapter) overrides.push(`chapter ${d.chapter} -> ${rule.chapter} (${rule.reason})`);
  if (d.supply !== '100') overrides.push(`supply ${d.supply.slice(0, 12)} -> 100`);
  const gc = ctx.valuation.goingConcernMicro;
  let floor = '0';
  if (rule.chapter === '11') {
    const asked = usd(d.auctionFloorUsd, 'auctionFloorUsd', overrides);
    // Floors are whole cents; a sub-cent ask would otherwise truncate to a zero floor.
    const askedMicro = (usdToMicro(asked) / 10_000n) * 10_000n;
    if (askedMicro > 0n && askedMicro <= gc) floor = microToUsd(askedMicro);
    else {
      overrides.push(`auction floor ${asked} -> ${microToUsd(gc)} (going concern)`);
      floor = microToUsd(gc);
    }
  } else if (d.auctionFloorUsd.trim() !== '0') overrides.push('auction floor cleared for chapter 7');
  return {
    chapter: rule.chapter,
    liquidationValueUsd: microToUsd(ctx.valuation.liquidationMicro),
    goingConcernValueUsd: microToUsd(gc),
    auctionFloorUsd: floor,
    supply: '100',
    rationale: d.rationale.slice(0, 6).map((r) => r.slice(0, 400)),
    overrides,
  };
}

/**
 * Rule-only ruling for admin-forced closes when the model fails validation twice: the debtor's own
 * ledger is the ceiling, anything it does not acknowledge is rejected. Cites only mirror-derived acks.
 */
export function fallbackRuling(i: {
  claimId: string;
  asset: LedgerAsset;
  claimedAtomic: bigint;
  customerCapAtomic: bigint;
  /** Ledger payables minus what other claims of this claimant already got. */
  supplierOutstandingAtomic: bigint;
  relatednessScore: number | null;
  ackTxIds: string[];
}): FinalRuling {
  let cls: ClaimClass = 'SUPPLIER';
  let allowed = 0n;
  let reason = 'Debtor ledger acknowledges no prepaid credit or open invoice for this claimant';
  if (i.customerCapAtomic > 0n) {
    cls = 'CUSTOMER';
    allowed = min(i.claimedAtomic, i.customerCapAtomic);
    reason = `Debtor ledger shows ${fmtAtomic(i.customerCapAtomic, i.asset)} of unused prepaid credit`;
  } else if (i.supplierOutstandingAtomic > 0n) {
    allowed = min(i.claimedAtomic, i.supplierOutstandingAtomic);
    reason = `Debtor ledger acknowledges ${fmtAtomic(i.supplierOutstandingAtomic, i.asset)} of unpaid invoices`;
  }
  const overrides = ['rule-based fallback: model ruling unavailable or invalid'];
  if (i.relatednessScore !== null && i.relatednessScore >= RELATED_SUBORDINATE_SCORE) {
    cls = 'SUBORDINATED';
    overrides.push(`class -> SUBORDINATED (relatedness ${i.relatednessScore})`);
  }
  return {
    claimId: i.claimId,
    verdict: allowed === 0n ? 'REJECT' : allowed < i.claimedAtomic ? 'REDUCE' : 'ACCEPT',
    cls,
    allowedAtomic: allowed.toString(),
    reasons: [reason],
    citedTxIds: i.ackTxIds.slice(0, 5),
    overrides,
  };
}
