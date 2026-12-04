import type { MirrorTx } from '../../lib/hedera/mirror.ts';
import { HBAR, USDC, tsSec } from './constants.ts';
import { principals, type Books, type Leg } from './books.ts';
import { origin, trace, type Core, type TraceHit } from './graph.ts';
import {
  SEQUENTIAL_SPAN, classOf, coCreatedWeight, combine, coreWeight, decayed, freshPayerWeight, intervalStats, machineTimingWeight, sequentialNeighbors,
  type Evidence, type RelClass,
} from './scoring.ts';
import type { MirrorRun } from './mirrorRun.ts';

/** Share of an account's recent outgoing payments (fees excluded) that went to any of `targets`. */
async function outflowShareTo(run: MirrorRun, id: string, targets: Set<string>) {
  let n = 0;
  let hit = 0;
  // desc from now hits empty 60-day slices first on quiet accounts, so walk up to 8 slices.
  for await (const t of run.pages<MirrorTx>(`/api/v1/transactions?account.id=${id}&type=debit&result=success&order=desc&limit=100`, 'transactions', 8)) {
    if (n >= 100) break;
    for (const [, m] of principals(t)) {
      if (!((m.get(id)?.amount ?? 0n) < 0n)) continue;
      n++;
      if ([...targets].some((t) => (m.get(t)?.amount ?? 0n) > 0n)) hit++;
    }
  }
  return { n, share: n ? hit / n : 0 };
}

/**
 * Risk signals that `payer` is on the auditee's side. `payments` are the payer's sales legs to the
 * auditee (may be empty, e.g. a Chapter claimant that never bought).
 */
export async function payerEvidence(run: MirrorRun, books: Books, ctx: Core, payer: string, payments: Leg[], hops = 3) {
  const ev: Evidence[] = [];
  const { core, suppliers } = ctx;
  const first = payments[0]?.ts ?? `${Math.floor(Date.now() / 1000)}.000000000`;
  const asset = payments[0]?.asset ?? HBAR;
  const reason = core.get(payer);
  if (reason) {
    const w = coreWeight(reason, payments.length > 0);
    ev.push({ kind: reason, weight: w, detail: w ? `in the auditee's related set (${reason})` : 'received payments from the auditee and never paid it back (supplier relationship)' });
  }
  if (suppliers.has(payer)) ev.push({ kind: 'RECIPROCAL', weight: 30, detail: 'the auditee also buys from this account over x402' });
  let tr: TraceHit | null = null;
  if (!reason) {
    tr = await trace(run, payer, asset, first, core, hops);
    if (tr.related) ev.push({ kind: `FUNDED_BY_${tr.reason}`, weight: decayed(tr.reason!, tr.hop!), detail: `hop ${tr.hop}: ${tr.path.join(' <- ')}` });
  }
  if (!ctx.members.has(payer)) {
    const o = await origin(run, payer);
    if (o.created && payments.length) {
      const age = tsSec(first) - tsSec(o.created);
      const w = freshPayerWeight(age);
      if (w) ev.push({ kind: 'FRESH_PAYER', weight: w, detail: `created ${Math.round(age)} s before its first payment` });
    }
    if (o.created && ctx.created.length) {
      const d = Math.min(...ctx.created.map((c) => Math.abs(tsSec(o.created!) - tsSec(c))));
      const w = coCreatedWeight(d);
      if (w) ev.push({ kind: 'CO_CREATED', weight: w, detail: `created ${Math.round(d)} s from the auditee` });
    }
    const sp = await outflowShareTo(run, payer, ctx.members);
    if (sp.n >= 3 && sp.share >= 0.9) ev.push({ kind: 'SINGLE_PURPOSE', weight: 25, detail: `${Math.round(100 * sp.share)}% of its last ${sp.n} outgoing payments went to the auditee` });
    const near = sequentialNeighbors(core, payer);
    if (near.length) ev.push({ kind: 'SEQUENTIAL_ID', weight: 40, detail: `account number within ${SEQUENTIAL_SPAN} of ${near.join(', ')}` });
  }
  const mt = machineTimingWeight(payments.map((l) => l.ts));
  if (mt.weight) ev.push({ kind: 'MACHINE_TIMING', weight: mt.weight, detail: `${mt.iv!.gaps} gaps, median ${mt.iv!.medianSec.toFixed(1)} s, cv ${mt.iv!.cv.toFixed(3)}` });
  const score = combine(ev.map((e) => e.weight));
  return { score, class: classOf(score), evidence: ev, trace: tr };
}

export type PayerFinding = {
  account: string;
  payments: number;
  usdMicro: string;
  units: Record<string, string>;
  first: string;
  last: string;
  relatedness: number;
  class: RelClass;
  evidence: Evidence[];
  trace: TraceHit | null;
};

export type PatternFinding = { code: string; score: number; detail: string };

export type Patterns = {
  schema: 'fiduciary.patterns/1';
  account: string;
  weighting: 'usd' | 'count';
  washScore: number;
  relatedShare: number;
  suspectShare: number;
  armsLengthShare: number;
  selfIssuedShare: number;
  concentration: { hhi: number; top1Share: number; payers: number };
  related: Record<string, string>;
  auditeeOrigin: { created: string | null; creator: string | null; funders: string[] };
  payers: PayerFinding[];
  findings: PatternFinding[];
};

/** Payer-level relatedness and account-level scores, weighted by USD when any sale is priced, else by count. */
export async function findPatterns(run: MirrorRun, books: Books, ctx: Core, hops = 3): Promise<Patterns> {
  const sales = books.legs.filter((l) => l.kind === 'X402_SALE');
  const byPayer = new Map<string, Leg[]>();
  for (const l of sales) {
    const p = l.counterparties[0];
    if (p) byPayer.set(p, [...(byPayer.get(p) ?? []), l]);
  }
  const payers: PayerFinding[] = await Promise.all(
    [...byPayer].map(async ([p, ls]) => {
      const r = await payerEvidence(run, books, ctx, p, ls, hops);
      const units: Record<string, string> = {};
      for (const l of ls) units[l.asset] = (BigInt(units[l.asset] ?? '0') + BigInt(l.amount)).toString();
      return {
        account: p,
        payments: ls.length,
        usdMicro: ls.reduce((s, l) => s + BigInt(l.usdMicro ?? '0'), 0n).toString(),
        units,
        first: ls[0]!.ts,
        last: ls[ls.length - 1]!.ts,
        relatedness: r.score,
        class: r.class,
        evidence: r.evidence,
        trace: r.trace,
      };
    }),
  );
  return summarize(books, ctx, payers);
}

/** Account-level scores from payer findings (pure). */
export function summarize(books: Books, ctx: Pick<Core, 'core' | 'origin'>, payers: PayerFinding[]): Patterns {
  const sales = books.legs.filter((l) => l.kind === 'X402_SALE');
  const priced = payers.some((p) => BigInt(p.usdMicro) > 0n);
  const w = (p: PayerFinding) => (priced ? Number(p.usdMicro) : p.payments);
  const total = payers.reduce((s, p) => s + w(p), 0) || 1;
  const shareOf = (f: (p: PayerFinding) => boolean) => payers.filter(f).reduce((s, p) => s + w(p), 0) / total;
  const shares = payers.map((p) => w(p) / total).sort((a, b) => b - a);
  const hhi = shares.reduce((s, x) => s + x * x, 0);
  const washScore = Math.round(payers.reduce((s, p) => s + w(p) * p.relatedness, 0) / total);
  const selfIssued =
    sales.filter((l) => l.asset !== HBAR && l.asset !== USDC && ctx.core.has(books.assets[l.asset]?.treasury ?? '')).length / (sales.length || 1);
  const has = (p: PayerFinding, re: RegExp, min = 0) => p.evidence.some((e) => re.test(e.kind) && e.weight >= min);
  const relatedShare = shareOf((p) => p.class === 'RELATED');
  const pct = (x: number) => Math.round(100 * x);
  const iv = intervalStats(sales.map((l) => l.ts));
  const findings: PatternFinding[] = [
    { code: 'RELATED_PARTY_REVENUE', score: pct(relatedShare), detail: `${payers.filter((p) => p.class === 'RELATED').length} of ${payers.length} payers show strong links to the auditee` },
    { code: 'CIRCULAR_FLOW', score: pct(shareOf((p) => has(p, /PAID_BY_AUDITEE|COSIGNER/))), detail: 'revenue from accounts the auditee paid or co-signed for' },
    { code: 'CONCENTRATION', score: payers.length ? pct(hhi) : 0, detail: `HHI ${hhi.toFixed(2)}, top payer ${pct(shares[0] ?? 0)}% of ${payers.length} payers` },
    { code: 'MACHINE_TIMING', score: pct(shareOf((p) => has(p, /^MACHINE_TIMING$/, 25))), detail: iv ? `${iv.gaps} gaps, cv ${iv.cv.toFixed(3)}` : 'too few sales to measure' },
    { code: 'FRESH_PAYERS', score: pct(shareOf((p) => has(p, /^FRESH_PAYER$/, 20))), detail: 'revenue from payers created under 1 h before paying' },
    { code: 'SELF_ISSUED_ASSET', score: pct(selfIssued), detail: 'sales paid in a token whose treasury is in the related set' },
  ];
  return {
    schema: 'fiduciary.patterns/1',
    account: books.account,
    weighting: priced ? 'usd' : 'count',
    washScore,
    relatedShare,
    suspectShare: shareOf((p) => p.class === 'SUSPECT'),
    armsLengthShare: payers.length ? shareOf((p) => p.class === 'ARMS_LENGTH') : 0,
    selfIssuedShare: selfIssued,
    concentration: { hhi, top1Share: shares[0] ?? 0, payers: payers.length },
    related: Object.fromEntries(ctx.core),
    auditeeOrigin: { created: ctx.origin.created, creator: ctx.origin.creator, funders: ctx.origin.funders },
    payers,
    findings,
  };
}
