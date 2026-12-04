import type { Books } from './books.ts';
import type { Patterns } from './patterns.ts';
import type { Reconciliation } from './ledger.ts';

export type OpinionKind = 'CLEAN' | 'QUALIFIED' | 'ADVERSE';

/** Shape read by Chapter's decision: micro-USD as decimal strings, counts as numbers, pct 0..100. */
export type Figures = {
  revenueUsdMicro: string;
  armsLengthRevenueUsdMicro: string;
  relatedRevenueUsdMicro: string;
  costsUsdMicro: string;
  sales: number;
  payers: number;
  independentPayers: number;
  marginPct: number;
  armsLengthMarginPct: number;
  washScore: number;
  relatedSharePct: number;
};

export const ADVERSE_BASIS = ['RELATED_SHARE_GE_50', 'SELF_ISSUED_ASSET_GE_50', 'LEDGER_OVERSTATED_GT_25'] as const;

const pct2 = (x: number) => Math.round(x * 10_000) / 100;
const clampPct = (x: number) => Math.min(100, Math.max(0, x));

/** Margin as a share of revenue, clamped to 0..100 (a loss reads 0; the raw figures carry the size). */
export const marginPct = (revenue: bigint, costs: bigint) =>
  revenue > 0n ? clampPct(pct2(Number(revenue - costs) / Number(revenue))) : 0;

export function figures(books: Books, pat: Patterns): Figures {
  const sum = (cls: string) => pat.payers.filter((p) => p.class === cls).reduce((s, p) => s + BigInt(p.usdMicro), 0n);
  const revenue = BigInt(books.totals.salesUsdMicro);
  const arm = sum('ARMS_LENGTH');
  const costs = BigInt(books.totals.purchasesUsdMicro) + BigInt(books.totals.fees.usdMicro);
  return {
    revenueUsdMicro: revenue.toString(),
    armsLengthRevenueUsdMicro: arm.toString(),
    relatedRevenueUsdMicro: sum('RELATED').toString(),
    costsUsdMicro: costs.toString(),
    sales: books.legs.filter((l) => l.kind === 'X402_SALE').length,
    payers: pat.payers.length,
    independentPayers: pat.payers.filter((p) => p.class === 'ARMS_LENGTH').length,
    marginPct: marginPct(revenue, costs),
    armsLengthMarginPct: marginPct(arm, costs),
    washScore: pat.washScore,
    relatedSharePct: pct2(pat.relatedShare),
  };
}

/** Spec 02 section 5 thresholds. Only called on tied books; untied books publish no opinion. */
export function decideOpinion(books: Books, pat: Patterns, rec: Reconciliation | null): { opinion: OpinionKind; basis: string[]; figures: Figures } {
  const f = figures(books, pat);
  const basis: string[] = [];
  if (pat.relatedShare >= 0.5) basis.push('RELATED_SHARE_GE_50');
  if (pat.selfIssuedShare >= 0.5) basis.push('SELF_ISSUED_ASSET_GE_50');
  if (rec && rec.overstatement > 0.25) basis.push('LEDGER_OVERSTATED_GT_25');
  const adverse = basis.length > 0;
  if (f.sales > 0 && f.independentPayers === 0) basis.push('NO_INDEPENDENT_BUYER');
  if (pat.relatedShare >= 0.15 && pat.relatedShare < 0.5) basis.push('RELATED_SHARE_GE_15');
  if (pat.suspectShare >= 0.25) basis.push('SUSPECT_SHARE_GE_25');
  if (!rec) basis.push('NO_LEDGER');
  else {
    if (rec.salesCoverage !== null && rec.salesCoverage < 0.9) basis.push('LEDGER_COVERAGE_LT_90');
    if (rec.overstatement > 0.05 && rec.overstatement <= 0.25) basis.push('LEDGER_OVERSTATED_GT_5');
    if (!rec.topic.submitKeySet) basis.push('LEDGER_TOPIC_UNAUTHENTICATED');
  }
  if (f.independentPayers < 3) basis.push('FEWER_THAN_3_INDEPENDENT_BUYERS');
  if (f.sales < 5) basis.push('FEWER_THAN_5_SALES');
  if (books.totals.unpricedSales > 0) basis.push('UNPRICED_REVENUE_ASSET');
  return { opinion: adverse ? 'ADVERSE' : basis.length ? 'QUALIFIED' : 'CLEAN', basis, figures: f };
}

/** Plain-language risk signals for each basis code; never accusations. */
export const BASIS_TEXT: Record<string, string> = {
  RELATED_SHARE_GE_50: 'Half or more of revenue comes from payers with strong links to the auditee',
  SELF_ISSUED_ASSET_GE_50: 'Half or more of sales are paid in a token issued from the auditee side',
  LEDGER_OVERSTATED_GT_25: 'More than 25% of revenue claims in the agent ledger are not supported on chain',
  NO_INDEPENDENT_BUYER: 'No buyer without links to the auditee was found',
  RELATED_SHARE_GE_15: '15% to 50% of revenue comes from payers with strong links to the auditee',
  SUSPECT_SHARE_GE_25: '25% or more of revenue comes from payers with moderate link signals',
  NO_LEDGER: 'No agent ledger was supplied, so self-reported figures could not be checked',
  LEDGER_COVERAGE_LT_90: 'The agent ledger records fewer than 90% of on-chain sales',
  LEDGER_OVERSTATED_GT_5: '5% to 25% of revenue claims in the agent ledger are not supported on chain',
  LEDGER_TOPIC_UNAUTHENTICATED: 'The ledger topic has no submit key, so anyone can append to it',
  FEWER_THAN_3_INDEPENDENT_BUYERS: 'Fewer than 3 independent buyers',
  FEWER_THAN_5_SALES: 'Fewer than 5 sales on record',
  UNPRICED_REVENUE_ASSET: 'Some revenue is in a token with no market price; it is counted in units, not USD',
};
