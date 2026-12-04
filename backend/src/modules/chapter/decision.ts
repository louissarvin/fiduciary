import { env, USDC_TOKEN_ID } from '../../config/main-config.ts';
import { prisma, Prisma } from '../../lib/prisma.ts';
import { getAccount } from '../../lib/hedera/mirror.ts';
import { AUDITOR, TRUSTEE } from '../../lib/hedera/operators.ts';
import { fmtUsd, hbarUsdMicro, tinybarToUsdMicro } from '../../lib/pricing.ts';
import { judge } from '../../lib/ai/groq.ts';
import { auditTrail } from '../../lib/hedera/auditTrail.ts';
import { HBAR_ASSET, paidFetch, type PaidPin, type PaidResult } from '../../lib/x402/client.ts';
import { bookEntry } from '../books/ledger.ts';
import type { Case } from '../../../prisma/generated/client.ts';
import { guardedFetch } from '../audit/testBuy.ts';
import { marginPct } from '../audit/opinion.ts';
import type { LedgerFold } from '../ledger-fold/fold.ts';
import { docket } from './docket.ts';
import { applyDecisionGuardrails, DecisionSchema, ruleChapter, type DecisionContext, type FinalDecision } from './guardrails.ts';
import { ESTATE_INITIAL_TINYBAR } from './policy.ts';

const REASONING_CHARS = 2_000;

const SYSTEM = `You are the bankruptcy trustee explaining the path for an insolvent AI agent's estate: Chapter 7 (liquidate: the estate cash is paid to creditors, the agent's identity is retired) or Chapter 11 (the estate cash is still paid to creditors, and the agent's identity and endpoint are also auctioned to a successor; proceeds join the estate).
The estate cash goes to creditors in both paths, so a sale never competes with it: it only adds proceeds. Prepaid credits stay creditor claims paid from the estate in both paths; the buyer does not assume them.
The input "valuation" is computed by code and is binding: liquidationValueUsd is the estate cash; goingConcernValueUsd is arm's-length revenue minus costs from the audit, a conservative price for the identity; "ruleChapter" is the chapter the rules select. Copy these values and the rule's chapter into your answer.
For chapter 11 you may set auctionFloorUsd at or below goingConcernValueUsd (a lower floor if the revenue history looks thin); for 7 set it to "0".
Amounts are USD decimal strings like "12.50". supply is always "100" (successor shares). Give 2 to 4 short rationale lines with the numbers you relied on. They are shown to the public: write plain sentences and never name input fields (say "the rules select Chapter 7", not "ruleChapter is 7"), and do not say "as provided" or "per valuation".`;

type AuditFigures = Partial<Record<'revenueUsdMicro' | 'armsLengthRevenueUsdMicro' | 'relatedRevenueUsdMicro' | 'costsUsdMicro', string | number>> &
  Partial<Record<'sales' | 'payers' | 'independentPayers' | 'marginPct' | 'armsLengthMarginPct' | 'washScore' | 'relatedSharePct', number>>;

const micro = (v: string | number | undefined) => {
  try {
    return BigInt(v ?? 0);
  } catch {
    return 0n;
  }
};

type PayerRow = { account?: unknown; class?: unknown; usdMicro?: unknown; payments?: unknown };

/**
 * Arm's-length revenue recomputed from the audit's payer list without `exclude` (Fiduciary's own
 * operators: the audit test buy and trustee pulls are not customers). Falls back to the audit figures
 * only when the audit stored no payer list.
 */
export function independentRevenue(f: AuditFigures, patterns: unknown, exclude: Set<string>) {
  const payers = (patterns as { payers?: unknown } | null)?.payers;
  if (!Array.isArray(payers)) return { armsLengthUsdMicro: micro(f.armsLengthRevenueUsdMicro), independentPayers: f.independentPayers ?? 0, sales: f.sales ?? null, excluded: 0 };
  let armsLengthUsdMicro = 0n;
  let independentPayers = 0;
  let sales = 0;
  let excluded = 0;
  for (const p of payers as PayerRow[]) {
    if (typeof p?.account !== 'string') continue;
    if (exclude.has(p.account)) {
      excluded++;
      continue;
    }
    sales += typeof p.payments === 'number' ? p.payments : 0;
    if (p.class !== 'ARMS_LENGTH') continue;
    independentPayers++;
    armsLengthUsdMicro += micro(typeof p.usdMicro === 'string' || typeof p.usdMicro === 'number' ? p.usdMicro : 0);
  }
  return { armsLengthUsdMicro, independentPayers, sales, excluded };
}

/** Only audits the debtor or its identity owner paid for; anyone else could pick the endpoint probed. */
export const auditPayers = (account: string, ownerAccount: string | null) => [account, ...(ownerAccount ? [ownerAccount] : [])];

/** Estate cash in micro-USD, excluding the trustee's account-creation float. */
export async function estateValue(estate: string) {
  const a = await getAccount(estate);
  if (!a) throw new Error(`estate ${estate} not on mirror yet`);
  const tinybar = BigInt(a.balance.balance) > ESTATE_INITIAL_TINYBAR ? BigInt(a.balance.balance) - ESTATE_INITIAL_TINYBAR : 0n;
  const usdc = BigInt(a.balance.tokens.find((t) => t.token_id === USDC_TOKEN_ID)?.balance ?? 0);
  const { microUsdPerHbar, source } = await hbarUsdMicro();
  return { tinybar, usdcAtomic: usdc, usdMicro: usdc + tinybarToUsdMicro(tinybar, microUsdPerHbar), priceSource: source, microUsdPerHbar };
}

type TestBuyRow = { status?: string; delivered?: boolean; httpStatus?: number | null };

/** Live only on proof of a sale: the counted audit's paid test buy delivered. A free 2xx or a bare 402 is not a business. */
export function testBuyLiveness(testBuy: TestBuyRow | null) {
  if (testBuy?.status === 'PAID' && testBuy.delivered === true) return { live: true, source: 'audit test buy PAID and delivered' };
  return { live: false, source: testBuy ? `audit test buy ${testBuy.status ?? 'unknown'}${testBuy.delivered ? ' (delivered)' : ''}` : 'no test buy on the counted audit' };
}

/** Paid test buy decides; the guarded probe is recorded for the docket but never makes an endpoint live. */
async function endpointLiveness(endpointUrl: string | null, testBuy: TestBuyRow | null) {
  const decided = testBuyLiveness(testBuy);
  if (decided.live || !endpointUrl) return { ...decided, probe: null };
  try {
    const r = await guardedFetch()(endpointUrl, { method: 'GET' });
    return { ...decided, probe: `HTTP ${r.status} (informational)` };
  } catch (e) {
    return { ...decided, probe: `failed: ${(e as Error).message.slice(0, 80)} (informational)` };
  }
}

// paidcheck (Bazaar, hedera:testnet): reads an x402 endpoint's 402 and checks its payee binding. $0.005 a call.
type LivenessCheckEnv = Partial<{ LIVENESS_CHECK_URL: string; LIVENESS_CHECK_PAY_TO: string; LIVENESS_CHECK_CAP_CENTS: number }>;
const cfg = env as typeof env & LivenessCheckEnv;
export const LIVENESS_CHECK: { url: string; pin: PaidPin } = {
  url: cfg.LIVENESS_CHECK_URL ?? 'https://api.paidcheck.dev/check',
  pin: { payTo: cfg.LIVENESS_CHECK_PAY_TO ?? '0.0.10398276', assets: [HBAR_ASSET], capCents: BigInt(cfg.LIVENESS_CHECK_CAP_CENTS ?? 5) },
};

const TIERS = new Set(['bound', 'unbound', 'mismatch', 'not-read']);
type CheckReport = { tier?: unknown; payTo?: unknown; hcsRef?: unknown };

export type ThirdPartyLiveness = {
  by: 'paidcheck';
  answered402: boolean | null;
  sellsForDebtor: boolean | null;
  tier: string | null;
  settleTxId: string | null;
  /** Raw paidcheck text (may echo debtor-controlled content): stored, never sent to the model. */
  thirdPartyText: { hcsRef: string | null; reason: string | null };
};

const NO_CHECK: Omit<ThirdPartyLiveness, 'settleTxId' | 'thirdPartyText'> = { by: 'paidcheck', answered402: null, sellsForDebtor: null, tier: null };
const text = (hcsRef: string | null, reason: string | null) => ({ hcsRef, reason });

/** Structured fields only: the model never sees third-party text. */
export const livenessForModel = (t: ThirdPartyLiveness | null) =>
  t && { by: t.by, answered402: t.answered402, sellsForDebtor: t.sellsForDebtor, tier: t.tier, paid: t.settleTxId !== null, basis: 'independent and informational; the rule uses the audit test buy' };

/** Reads paidcheck's answer. Its 400 "could not read the seller's 402" is unsettled, so a dead endpoint costs nothing. */
export function summarizeLivenessCheck(r: Pick<PaidResult, 'httpStatus' | 'body' | 'settleTxId' | 'reason'>, debtor: string): ThirdPartyLiveness {
  const out: ThirdPartyLiveness = { ...NO_CHECK, settleTxId: r.settleTxId, thirdPartyText: text(null, null) };
  const body = (r.body ?? {}) as { reports?: unknown; error?: unknown };
  const reports = Array.isArray(body.reports) ? (body.reports as CheckReport[]).filter((x) => x && typeof x === 'object') : [];
  if (r.httpStatus !== null && r.httpStatus < 300 && r.settleTxId && reports.length) {
    const own = reports.find((x) => x.payTo === debtor);
    const pick = own ?? reports[0]!;
    return {
      ...out,
      answered402: true,
      sellsForDebtor: !!own,
      tier: typeof pick.tier === 'string' && TIERS.has(pick.tier) ? pick.tier : null,
      thirdPartyText: text(typeof pick.hcsRef === 'string' ? pick.hcsRef.slice(0, 40) : null, null),
    };
  }
  const err = typeof body.error === 'string' ? body.error.slice(0, 160) : null;
  if (r.httpStatus === 400 && err && /could not read the seller's 402/i.test(err)) return { ...out, answered402: false, thirdPartyText: text(null, err) };
  return { ...out, thirdPartyText: text(null, (err ?? r.reason ?? `http ${r.httpStatus}`).slice(0, 160)) };
}

/** Independent paid read of the debtor endpoint, paid by TRUSTEE and booked. Informational: never feeds the rule. */
async function thirdPartyLiveness(caseId: string, endpointUrl: string | null, debtor: string): Promise<ThirdPartyLiveness | null> {
  if (!endpointUrl?.startsWith('https://')) return null;
  try {
    // Same key and body on a retried decision replays the first answer without paying again (24 h).
    const r = await paidFetch(
      LIVENESS_CHECK.url,
      { method: 'POST', headers: { 'content-type': 'application/json', 'idempotency-key': `fiduciary-decision-${caseId}` }, body: JSON.stringify({ url: endpointUrl }) },
      TRUSTEE,
      LIVENESS_CHECK.pin,
    );
    if (r.paid) {
      await bookEntry({ type: 'COST', category: 'TEST_BUY', amountAtomic: r.paid.amount, asset: r.paid.asset === HBAR_ASSET ? 'HBAR' : 'USDC', counterparty: r.paid.payTo, txId: r.paid.settleTxId, note: `paidcheck liveness case ${caseId}` }).catch(
        (err: unknown) => auditTrail.log.error({ err: String(err).slice(0, 300), caseId, txId: r.paid?.settleTxId }, 'liveness check paid but not booked'),
      );
    }
    return summarizeLivenessCheck(r, debtor);
  } catch (e) {
    return { ...NO_CHECK, settleTxId: null, thirdPartyText: text(null, (e as Error).message.slice(0, 160)) };
  }
}

export type DecisionOutcome = { decision: FinalDecision; model: string; reasoning: string | null; inputs: Record<string, unknown> };

/** Gathers inputs, asks the model, applies decision guardrails. Only side effect: one paid, booked liveness check per case. */
export async function decide(k: Pick<Case, 'id' | 'account' | 'estateAccount' | 'enrollmentId'>, fold: LedgerFold): Promise<DecisionOutcome> {
  if (!k.estateAccount) throw new Error('case has no estate');
  const enrollment = await prisma.enrollment.findUnique({ where: { id: k.enrollmentId }, select: { ownerAccount: true } });
  const [estate, audit, claims] = await Promise.all([
    estateValue(k.estateAccount),
    prisma.audit.findFirst({ where: { account: k.account, status: 'done', payer: { in: auditPayers(k.account, enrollment?.ownerAccount ?? null) } }, orderBy: { createdAt: 'desc' } }),
    prisma.claim.findMany({ where: { caseId: k.id, status: 'RULED' }, select: { cls: true, allowedAtomic: true, asset: true } }),
  ]);
  const f = (audit?.figures ?? {}) as AuditFigures;
  const [liveness, thirdParty] = await Promise.all([
    endpointLiveness(audit?.endpointUrl ?? null, (audit?.testBuy ?? null) as TestBuyRow | null),
    thirdPartyLiveness(k.id, audit?.endpointUrl ?? null, k.account),
  ]);
  const indep = independentRevenue(f, audit?.patterns ?? null, new Set([AUDITOR.id, TRUSTEE.id]));
  const armsLength = indep.armsLengthUsdMicro;
  const hasIndependentRevenue = armsLength > 0n && indep.independentPayers > 0;

  // Conservative: a buyer pays at most what the business has earned at arm's length so far.
  const costs = micro(f.costsUsdMicro);
  const goingConcernMicro = hasIndependentRevenue && armsLength > costs ? armsLength - costs : 0n;
  const ctx: DecisionContext = { endpointLive: liveness.live, independentRevenue: hasIndependentRevenue, valuation: { liquidationMicro: estate.usdMicro, goingConcernMicro } };
  const rule = ruleChapter(ctx);

  const allowedByClass: Record<string, string> = {};
  for (const c of claims) allowedByClass[c.cls ?? 'NONE'] = (BigInt(allowedByClass[c.cls ?? 'NONE'] ?? '0') + BigInt(c.allowedAtomic ?? '0')).toString();

  const inputs = {
    estate: { usd: fmtUsd(estate.usdMicro), tinybar: estate.tinybar.toString(), usdcAtomic: estate.usdcAtomic.toString(), hbarPriceSource: estate.priceSource },
    liquidationValueUsd: fmtUsd(estate.usdMicro),
    audit: audit
      ? {
          opinion: audit.opinion,
          revenueUsd: fmtUsd(micro(f.revenueUsdMicro)),
          armsLengthRevenueUsd: fmtUsd(armsLength),
          relatedRevenueUsd: fmtUsd(micro(f.relatedRevenueUsdMicro)),
          costsUsd: fmtUsd(micro(f.costsUsdMicro)),
          sales: indep.sales,
          independentPayers: indep.independentPayers,
          fiduciaryPayersExcluded: indep.excluded,
          armsLengthMarginPct: marginPct(armsLength, micro(f.costsUsdMicro)),
          washScore: f.washScore ?? null,
        }
      : null,
    customers: Object.values(fold.customers).filter((c) => c.credits > 0).length,
    prepaidObligationsAtomic: fold.prepaidLiabilityAtomic,
    ledgerAsset: fold.asset,
    allowedClaimsAtomicByClass: allowedByClass,
    endpoint: { live: liveness.live, source: liveness.source, probe: liveness.probe, thirdParty },
    valuation: {
      liquidationValueUsd: fmtUsd(estate.usdMicro),
      goingConcernValueUsd: fmtUsd(goingConcernMicro),
      basis: "arm's-length revenue minus costs (audit)",
      ruleChapter: rule.chapter,
      ruleReason: rule.reason,
    },
  };

  const modelInput = { ...inputs, endpoint: { ...inputs.endpoint, thirdParty: livenessForModel(thirdParty) } };
  const r = await judge({ name: 'decision', schema: DecisionSchema, system: SYSTEM, input: modelInput, effort: 'medium' });
  const decision = applyDecisionGuardrails(r.data, ctx);
  return { decision, model: r.model, reasoning: r.reasoning?.slice(0, REASONING_CHARS) ?? null, inputs };
}

const thirdPartyDocket = (inputs: Record<string, unknown>) => {
  const t = (inputs.endpoint as { thirdParty?: ThirdPartyLiveness | null } | undefined)?.thirdParty;
  return t ? { by: t.by, answered402: t.answered402, tier: t.tier, tx: t.settleTxId } : null;
};

/** Docket DECISION, then RULED -> DECIDED. Settlement owns the case from here. */
export async function recordDecision(caseId: string, o: DecisionOutcome) {
  const d = o.decision;
  await docket(caseId, 'DECISION', {
    chapter: d.chapter,
    auctionFloorUsd: d.auctionFloorUsd,
    supply: d.supply,
    liquidationValueUsd: d.liquidationValueUsd,
    goingConcernValueUsd: d.goingConcernValueUsd,
    rationale: d.rationale[0]?.slice(0, 220) ?? null,
    overrides: d.overrides.length,
    thirdPartyCheck: thirdPartyDocket(o.inputs),
  });
  const moved = await prisma.case.updateMany({
    where: { id: caseId, status: 'RULED' },
    data: {
      status: 'DECIDED',
      chapter: d.chapter,
      decision: { ...d, model: o.model, reasoning: o.reasoning, inputs: o.inputs, decidedAt: new Date().toISOString() } as Prisma.InputJsonValue,
    },
  });
  return moved.count === 1;
}
