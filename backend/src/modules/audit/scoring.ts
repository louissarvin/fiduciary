import { accountNum, tsSec } from './constants.ts';

export type RelClass = 'RELATED' | 'SUSPECT' | 'ARMS_LENGTH';
export type Evidence = { kind: string; weight: number; detail: string };

/** Weight when a payer is itself in the auditee's related set (spec 02 section 2). */
export const CORE_WEIGHT: Record<string, number> = {
  AUDITEE: 100,
  SAME_KEY: 100,
  LEDGER_INTERNAL: 100,
  COSIGNER: 95,
  AUDITEE_CREATOR: 90,
  AUDITEE_FUNDER: 85,
  PAID_BY_AUDITEE: 85,
};

/** Hop 1, 2, 3 multipliers for a funding-graph link to the core. */
export const HOP_DECAY = [1, 0.95, 0.75, 0.55] as const;

export const decayed = (reason: string, hop: number) =>
  Math.round((CORE_WEIGHT[reason] ?? 80) * (HOP_DECAY[hop] ?? 0));

/** Noisy-OR: relatedness = 100 x (1 - product(1 - w/100)). Several weak signals add up; one strong link suffices. */
export const combine = (weights: number[]) =>
  Math.round(100 * (1 - weights.reduce((acc, w) => acc * (1 - Math.min(100, Math.max(0, w)) / 100), 1)));

export const classOf = (score: number): RelClass => (score >= 80 ? 'RELATED' : score >= 40 ? 'SUSPECT' : 'ARMS_LENGTH');

/** Creation within 600 s of the auditee: 35, within 1 h: 20. */
export const coCreatedWeight = (deltaSec: number) => (deltaSec < 600 ? 35 : deltaSec < 3600 ? 20 : 0);

/** Created under 1 h before its first payment: 20, under 24 h: 10. */
export const freshPayerWeight = (ageSec: number) => (ageSec < 3600 ? 20 : ageSec < 86_400 ? 10 : 0);

/** Testnet mints roughly 10 accounts a minute, so 20 numbers is about 2 minutes apart. */
export const SEQUENTIAL_SPAN = 20;

// Members that are the auditee's own identity; funders and payees are counterparties, so adjacency to them is noise.
const IDENTITY_REASONS = new Set(['AUDITEE', 'SAME_KEY', 'COSIGNER', 'AUDITEE_CREATOR', 'LEDGER_INTERNAL']);

/** Identity members of the core whose account number is within SEQUENTIAL_SPAN of `payer`. */
export const sequentialNeighbors = (core: Map<string, string>, payer: string) =>
  [...core]
    .filter(([id, why]) => id !== payer && IDENTITY_REASONS.has(why) && Math.abs(accountNum(id) - accountNum(payer)) <= SEQUENTIAL_SPAN)
    .map(([id]) => id);

/** Being paid by the auditee only signals relatedness if money came back (circular flow); a plain supplier scores 0. */
export const coreWeight = (reason: string, paidAuditee: boolean) =>
  reason === 'PAID_BY_AUDITEE' && !paidAuditee ? 0 : (CORE_WEIGHT[reason] ?? 80);

export function intervalStats(ts: string[]) {
  const s = ts.map(tsSec).sort((a, b) => a - b);
  const gaps = s.slice(1).map((x, i) => x - s[i]!);
  if (gaps.length < 4) return null;
  const mean = gaps.reduce((a, b) => a + b, 0) / gaps.length;
  const sd = Math.sqrt(gaps.reduce((a, b) => a + (b - mean) ** 2, 0) / gaps.length);
  const sorted = [...gaps].sort((a, b) => a - b);
  const median = sorted[Math.floor(sorted.length / 2)]!;
  const nearMedian = gaps.filter((g) => Math.abs(g - median) <= Math.max(2, median * 0.02)).length / gaps.length;
  return { gaps: gaps.length, meanSec: mean, cv: mean > 0 ? sd / mean : 0, medianSec: median, nearMedianShare: nearMedian };
}

/** 5+ payments with near-constant gaps: 25; loosely regular: 10. */
export function machineTimingWeight(ts: string[]) {
  const iv = intervalStats(ts);
  if (!iv) return { weight: 0, iv };
  if (iv.cv < 0.1 || iv.nearMedianShare >= 0.8) return { weight: 25, iv };
  return { weight: iv.cv < 0.25 ? 10 : 0, iv };
}
