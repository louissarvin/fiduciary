import { env, USDC_TOKEN_ID } from '../../config/main-config.ts';
import { prisma, Prisma } from '../../lib/prisma.ts';
import { TRUSTEE } from '../../lib/hedera/operators.ts';
import { cryptoAllowances, getAccount, tokenAllowances, tokenBalance } from '../../lib/hedera/mirror.ts';
import type { Case, Claim } from '../../../prisma/generated/client.ts';
import type { LedgerFold } from '../ledger-fold/fold.ts';
import { docket, type DocketType } from './docket.ts';
import { buildEstateCreate, buildTurnover, landed, submitEstateCreate, submitTransfer, validStartSec } from './estate.ts';
import { trail } from '../../lib/hedera/auditTrail.ts';
import { decide, recordDecision } from './decision.ts';
import { ruleCase } from './rulings.ts';
import { foldAgentLedger } from './watch.ts';
import { ESTATE_INITIAL_TINYBAR, planTurnover } from './policy.ts';
import { errMsg, withLock, type Log } from './lock.ts';

// Case statuses this module drives; DECIDED and later belong to settlement.
export const CHAPTER_ACTIVE = ['OPEN', 'TURNOVER', 'CLAIMS', 'RULED'] as const;

const TX_LANDING_SEC = 180; // valid duration 120 s plus mirror lag
const MAX_PULL_FAILURES = 3;
const PENDING_CLAIM_GRACE_MS = 3 * 60_000;

export type TurnoverState = {
  estateTxId?: string;
  estateFloatTinybar?: string;
  ledgerAsset?: 'USDC' | 'HBAR';
  pull?: { txId: string | null; tinybar: string; usdcAtomic: string; status: 'PENDING' | 'SUCCESS' | 'NOTHING' | 'FAILED'; error?: string };
  pullFailures?: number;
};

const nowSec = () => Math.floor(Date.now() / 1000);
const stateOf = (k: Case) => (k.turnover ?? {}) as TurnoverState;
const saveState = (id: string, s: TurnoverState) => prisma.case.update({ where: { id }, data: { turnover: s as Prisma.InputJsonValue } });
const hasDocket = async (caseId: string, type: DocketType) => !!(await prisma.docketEvent.findFirst({ where: { caseId, type }, select: { id: true } }));

async function ledgerOf(k: Case): Promise<LedgerFold> {
  const e = await prisma.enrollment.findUniqueOrThrow({ where: { id: k.enrollmentId }, select: { ledgerTopicId: true } });
  return foldAgentLedger(k.account, e.ledgerTopicId);
}

/** Posts the CLAIM docket once per claim (keyed by claimId in the payload) and stores its HCS seq. */
export async function docketClaim(c: Claim) {
  const seen = await prisma.docketEvent.findFirst({ where: { caseId: c.caseId, type: 'CLAIM', payload: { path: ['claimId'], equals: c.id } } });
  const ev =
    seen ??
    (await docket(c.caseId, 'CLAIM', {
      claimId: c.id,
      claimant: c.claimant,
      source: c.source,
      cls: c.cls,
      amountAtomic: c.amountAtomic,
      asset: c.asset,
      evidence: Array.isArray((c.evidence as { txIds?: unknown[] })?.txIds) ? (c.evidence as { txIds: unknown[] }).txIds.length : 0,
    }));
  if (c.docketSeq === null && ev.hcsSeq !== null) await prisma.claim.update({ where: { id: c.id }, data: { docketSeq: ev.hcsSeq } });
}

/** OPEN: create the estate (resumable by tx id), docket OPEN, then TURNOVER. */
async function stepOpen(k: Case): Promise<boolean> {
  const s = stateOf(k);
  if (!k.estateAccount) {
    if (s.estateTxId) {
      const l = await landed(s.estateTxId);
      if (l.state === 'SUCCESS' && l.entityId) {
        await prisma.case.update({ where: { id: k.id }, data: { estateAccount: l.entityId } });
        return true;
      }
      if (l.state === 'UNKNOWN' && nowSec() - validStartSec(s.estateTxId) < TX_LANDING_SEC) return false;
    }
    const { tx, txId } = buildEstateCreate(k.id);
    await saveState(k.id, { ...s, estateTxId: txId, estateFloatTinybar: ESTATE_INITIAL_TINYBAR.toString() });
    const estate = await submitEstateCreate(tx);
    await prisma.case.update({ where: { id: k.id }, data: { estateAccount: estate } });
    // AUDIT_TRAIL: record our own on-chain action; fire-and-forget, never blocks or fails this path.
    trail({ actor: 'TRUSTEE', action: 'ESTATE_CREATED', ref: k.id, txIds: [txId], chain: 'hedera' });
    return true;
  }
  if (!(await hasDocket(k.id, 'OPEN'))) {
    const d = (k.triggerDetail ?? {}) as { reasons?: string[] };
    await docket(k.id, 'OPEN', {
      account: k.account,
      agentId: k.agentId,
      trigger: k.trigger,
      reason: d.reasons?.[0]?.slice(0, 160) ?? null,
      estate: k.estateAccount,
      estateTxId: s.estateTxId ?? null,
      claimsWindowSec: env.CLAIMS_WINDOW_SEC,
    });
  }
  return (await prisma.case.updateMany({ where: { id: k.id, status: 'OPEN' }, data: { status: 'TURNOVER' } })).count === 1;
}

/** Live pull plan: agent balances and remaining allowances from the mirror. */
async function currentPlan(agent: string) {
  const [acct, usdc, h, t] = await Promise.all([getAccount(agent), tokenBalance(agent, USDC_TOKEN_ID), cryptoAllowances(agent, TRUSTEE.id), tokenAllowances(agent, TRUSTEE.id, USDC_TOKEN_ID)]);
  return planTurnover({
    hbarBalance: BigInt(acct?.balance.balance ?? 0),
    hbarAllowance: BigInt(h.find((a) => a.spender === TRUSTEE.id)?.amount ?? 0),
    usdcBalance: usdc,
    usdcAllowance: BigInt(t.find((a) => a.spender === TRUSTEE.id)?.amount ?? 0),
  });
}

/** TURNOVER: approved pull into the estate (resumable), docket TURNOVER, preload claims, open the window. */
async function stepTurnover(k: Case, log: Log): Promise<boolean> {
  let s = stateOf(k);
  const estate = k.estateAccount!;

  if (s.pull?.status === 'PENDING' && s.pull.txId) {
    const l = await landed(s.pull.txId);
    if (l.state === 'SUCCESS') s = { ...s, pull: { ...s.pull, status: 'SUCCESS' } };
    else if (l.state === 'UNKNOWN' && nowSec() - validStartSec(s.pull.txId) < TX_LANDING_SEC) return false;
    else {
      const failures = (s.pullFailures ?? 0) + 1;
      const error = l.state === 'FAILED' ? l.result : 'never reached consensus';
      s = failures >= MAX_PULL_FAILURES ? { ...s, pullFailures: failures, pull: { ...s.pull, status: 'FAILED', error } } : { ...s, pullFailures: failures, pull: undefined };
      log.warn({ caseId: k.id, failures, error }, 'chapter turnover pull failed');
    }
    await saveState(k.id, s);
  }

  if (!s.pull) {
    const plan = await currentPlan(k.account);
    if (plan.tinybar === 0n && plan.usdcAtomic === 0n) {
      s = { ...s, pull: { txId: null, tinybar: '0', usdcAtomic: '0', status: 'NOTHING' } };
      await saveState(k.id, s);
    } else {
      const { tx, txId } = buildTurnover({ caseId: k.id, agent: k.account, estate, ...plan });
      s = { ...s, pull: { txId, tinybar: plan.tinybar.toString(), usdcAtomic: plan.usdcAtomic.toString(), status: 'PENDING' } };
      await saveState(k.id, s);
      await submitTransfer(tx); // throws on failure; the next tick resolves it from the mirror
      s = { ...s, pull: { ...s.pull!, status: 'SUCCESS' } };
      await saveState(k.id, s);
      log.info({ caseId: k.id, txId, tinybar: plan.tinybar.toString(), usdcAtomic: plan.usdcAtomic.toString() }, 'chapter turnover pulled');
      // AUDIT_TRAIL: record our own on-chain action; fire-and-forget, never blocks or fails this path.
      trail({ actor: 'TRUSTEE', action: 'TURNOVER_PULL', ref: k.id, txIds: [txId], chain: 'hedera' });
    }
  }
  if (s.pull!.status === 'PENDING') return false;

  const fold = await ledgerOf(k);
  if (s.ledgerAsset !== fold.asset) await saveState(k.id, (s = { ...s, ledgerAsset: fold.asset }));
  await preloadClaims(k, fold);

  const claimsCloseAt = new Date(Date.now() + env.CLAIMS_WINDOW_SEC * 1000);
  if (!(await hasDocket(k.id, 'TURNOVER'))) {
    await docket(k.id, 'TURNOVER', {
      estate,
      txId: s.pull!.txId,
      status: s.pull!.status,
      tinybar: s.pull!.tinybar,
      usdcAtomic: s.pull!.usdcAtomic,
      claimsCloseAt: claimsCloseAt.toISOString(),
    });
  }
  const moved = await prisma.case.updateMany({ where: { id: k.id, status: 'TURNOVER' }, data: { status: 'CLAIMS', claimsCloseAt } });
  const preloaded = await prisma.claim.findMany({ where: { caseId: k.id, source: 'PRELOAD', docketSeq: null } });
  for (const c of preloaded) await docketClaim(c);
  return moved.count === 1;
}

/** Each customer's unused prepaid credit and each acknowledged open payable becomes a provisional claim. */
async function preloadClaims(k: Case, fold: LedgerFold) {
  if (await prisma.claim.findFirst({ where: { caseId: k.id, source: 'PRELOAD' }, select: { id: true } })) return;
  const rows: Prisma.ClaimCreateManyInput[] = [];
  for (const [claimant, c] of Object.entries(fold.customers)) {
    if (BigInt(c.prepaidAtomic) <= 0n || claimant === k.account) continue;
    rows.push({ caseId: k.id, claimant, source: 'PRELOAD', cls: 'CUSTOMER', amountAtomic: c.prepaidAtomic, asset: fold.asset, evidence: { txIds: [...c.ackTxIds, ...c.paymentTxIds].slice(0, 10) }, note: `${c.credits} unused credits in the debtor ledger`, status: 'FILED' });
  }
  for (const [claimant, s] of Object.entries(fold.suppliers)) {
    if (BigInt(s.outstandingAtomic) <= 0n || claimant === k.account) continue;
    const acks = Object.values(s.invoices).flatMap((i) => (i.ackTxId && BigInt(i.amountAtomic) > BigInt(i.paidAtomic) ? [i.ackTxId] : []));
    rows.push({ caseId: k.id, claimant, source: 'PRELOAD', cls: 'SUPPLIER', amountAtomic: s.outstandingAtomic, asset: fold.asset, evidence: { txIds: acks.slice(0, 10) }, note: 'unpaid invoices acknowledged in the debtor ledger', status: 'FILED' });
  }
  if (rows.length) await prisma.claim.createMany({ data: rows });
}

/** CLAIMS: after the window (or when forced) rule every claim; RULED once none is outstanding. */
async function stepClaims(k: Case, force: boolean, log: Log): Promise<boolean> {
  const undocketed = await prisma.claim.findMany({ where: { caseId: k.id, status: { in: ['FILED', 'MANUAL', 'RULED'] }, docketSeq: null } });
  for (const c of undocketed) await docketClaim(c);

  const open = k.claimsCloseAt && k.claimsCloseAt.getTime() > Date.now();
  if (open && !force) return false;
  if (open && force) {
    await prisma.case.update({ where: { id: k.id }, data: { claimsCloseAt: new Date() } });
    await docket(k.id, 'NOTE', { note: 'claims window closed early by the trustee' });
  }

  await ruleCase(k.id, k.account, await ledgerOf(k), force, log);

  const outstanding = await prisma.claim.count({
    where: {
      caseId: k.id,
      OR: [{ status: { in: ['FILED', 'MANUAL'] } }, ...(force ? [] : [{ status: 'PENDING_PAYMENT', createdAt: { gt: new Date(Date.now() - PENDING_CLAIM_GRACE_MS) } }])],
    },
  });
  if (outstanding) return false;
  return (await prisma.case.updateMany({ where: { id: k.id, status: 'CLAIMS' }, data: { status: 'RULED' } })).count === 1;
}

/** RULED: chapter 7 or 11 decision; DECIDED hands the case to settlement. */
async function stepRuled(k: Case): Promise<boolean> {
  const outcome = await decide(k, await ledgerOf(k));
  return recordDecision(k.id, outcome);
}

/**
 * Drives one case forward until it waits on something or reaches DECIDED. Idempotent: every
 * transition is an updateMany guarded on the expected status, and external txs resume by tx id.
 */
export async function advanceCase(caseId: string, log: Log, force = false) {
  return withLock(`case:${caseId}`, async () => {
    const steps: string[] = [];
    for (let i = 0; i < 6; i++) {
      const k = await prisma.case.findUnique({ where: { id: caseId } });
      if (!k || !(CHAPTER_ACTIVE as readonly string[]).includes(k.status)) break;
      try {
        const moved =
          k.status === 'OPEN' ? await stepOpen(k)
          : k.status === 'TURNOVER' ? await stepTurnover(k, log)
          : k.status === 'CLAIMS' ? await stepClaims(k, force, log)
          : await stepRuled(k);
        if (k.lastError) await prisma.case.update({ where: { id: k.id }, data: { lastError: null } });
        if (!moved) break;
        steps.push(k.status);
      } catch (e) {
        await prisma.case.update({ where: { id: k.id }, data: { lastError: `${k.status}: ${errMsg(e)}` } });
        log.error({ caseId, status: k.status, err: errMsg(e) }, 'chapter case step failed');
        if (force) throw e;
        break;
      }
    }
    const k = await prisma.case.findUnique({ where: { id: caseId }, select: { status: true, lastError: true } });
    return { steps, status: k?.status ?? null, lastError: k?.lastError ?? null };
  });
}
