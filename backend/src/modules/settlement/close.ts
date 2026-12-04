import { PrecheckStatusError } from '@hiero-ledger/sdk';
import type { Address } from 'viem';
import { env, ERC8004_IDENTITY, USDC_TOKEN_ID } from '../../config/main-config.ts';
import { prisma, Prisma } from '../../lib/prisma.ts';
import { TRUSTEE } from '../../lib/hedera/operators.ts';
import { accountByEvm, getAccount, mirror, tokenBalance } from '../../lib/hedera/mirror.ts';
import { toMirrorTxId } from '../../lib/hedera/ids.ts';
import { HCS_MAX_BYTES } from '../../lib/hedera/hcs.ts';
import { sepoliaPublic } from '../../lib/evm/clients.ts';
import { ownerOf, preflightIdentityTransfer, transferFromCalldata } from '../../lib/evm/erc8004.ts';
import { fmtUsd, hbarUsdMicro, TINYBAR_PER_HBAR, tinybarToUsdMicro } from '../../lib/pricing.ts';
import type { Case } from '../../../prisma/generated/client.ts';
import { bookEntry } from '../books/ledger.ts';
import { docket } from '../chapter/docket.ts';
import { errMsg, withLock, type Log } from '../chapter/lock.ts';
import { ESTATE_INITIAL_TINYBAR } from '../chapter/policy.ts';
import { buildCloseBatch, estimateBatchBytes, executeBatch, planInners, type BatchOutcome, type PayoutLine } from './batch.ts';
import { consentMessage, findConsent } from './consent.ts';
import { successorCall, successorNote, type SuccessorNote } from './successor.ts';
import { escrowUnpayable, successorUnsafe, unpayable, type PayeeAccount, type PayLine } from './payees.ts';
import { mirrorBatch, mirrorInnerStatuses } from './receipts.ts';
import { consentRequestEstate, consentRequestHash, consentRequestPrice, parseAuction, parseClose, type AuctionState, type CloseState } from './state.ts';
import { testCurrencyLabel } from './cca-chain.ts';
import { trail, type TrailEvent } from '../../lib/hedera/auditTrail.ts';
import { CLASS_ORDER, FEE_BPS, FEE_CAP_MICRO, computeWaterfall, serializeWaterfall, type ClaimClass, type WaterfallClaim } from './waterfall.ts';

export const MAX_CLOSE_ATTEMPTS = 3;
// A submitted batch not on the mirror after this long never reached consensus (inner validity is 120 s).
const SUBMIT_EXPIRY_MS = 5 * 60_000;

export type CloseResult =
  | { status: 'NOT_ELIGIBLE'; reason: string }
  | { status: 'CONSENT_REQUESTED' | 'AWAITING_CONSENT'; estateMicro: string; thresholdMicro: string }
  | { status: 'BUSY' | 'PENDING' }
  | { status: 'FAILED'; outerId: string | null; error: string }
  | { status: 'CLOSED'; outerId: string; inners: BatchOutcome['inners']; successor: SuccessorNote | null };

const isBigintString = (s: string | null | undefined): s is string => !!s && /^\d+$/.test(s);

/** Why a case cannot close yet, or null. */
async function ineligible(k: Case): Promise<string | null> {
  if (!k.estateAccount) return 'no estate account';
  if (k.status === 'DECIDED' && k.chapter === '11') return 'chapter 11 needs its auction first';
  if (k.status === 'DECIDED' && k.chapter !== '7') return `unknown chapter ${k.chapter}`;
  if (k.status === 'AUCTION' && parseAuction(k.auction)?.phase !== 'SETTLED') return 'auction not settled';
  if (!['DECIDED', 'AUCTION', 'CONSENT'].includes(k.status)) return `case is ${k.status}`;
  return null;
}

/**
 * Residual and consent belong to whoever owns the identity now (it may have moved since enrollment).
 * An owner with no Hedera account gets its EVM address, which the payee check then escrows.
 */
async function ownerAccountOf(k: Case) {
  const e = await prisma.enrollment.findUnique({ where: { id: k.enrollmentId } });
  if (!e) throw new Error('enrollment missing');
  const evm = (await ownerOf(BigInt(k.agentId))).toLowerCase();
  if (evm === e.owner.toLowerCase() && e.ownerAccount) return e.ownerAccount;
  return (await accountByEvm(evm)) ?? evm;
}

/** Per-account reason a payout would fail the batch, from the mirror. */
async function payeeVerdicts(lines: PayLine[], trustee: string) {
  const out = new Map<string, string | null>();
  for (const l of lines) {
    if (l.account === trustee || out.has(l.account) || (l.usdcMicro === 0n && l.tinybar === 0n)) continue;
    const usdc = lines.some((x) => x.account === l.account && x.usdcMicro > 0n);
    const isId = /^0\.0\.\d+$/.test(l.account);
    const acct = isId ? ((await getAccount(l.account)) as PayeeAccount) : null;
    const rel = isId && usdc ? await mirror<{ tokens: unknown[] }>(`/api/v1/accounts/${l.account}/tokens?token.id=${USDC_TOKEN_ID}`) : null;
    out.set(l.account, unpayable({ account: l.account, acct, usdc, usdcAssociated: !!rel?.tokens.length }));
  }
  return out;
}

/**
 * Why the auction winner must not get the identity on Hedera, or null. A Hedera auction's winner already is a
 * Hedera address (account alias or hollow, HIP-583), so only the Hedera checks (mirror contract, deleted) apply.
 */
async function successorCheck(to: Address, chain: 'sepolia' | 'hedera' = 'sepolia') {
  const [sepoliaCode, contract, hederaAccount] = await Promise.all([
    chain === 'hedera' ? undefined : sepoliaPublic.getCode({ address: to }),
    mirror<{ contract_id: string }>(`/api/v1/contracts/${to}`),
    getAccount(to.toLowerCase())
  ]);
  return successorUnsafe({ to, sepoliaCode, hederaContract: !!contract?.contract_id, hederaAccount });
}

/**
 * Pure core of a close: what the estate holds now is all that is distributed (nothing is pulled at close),
 * and the trustee's account-creation float, which is not estate property, goes back to TRUSTEE.
 */
export function estateDistribution(x: {
  tinybarTotal: bigint;
  usdcMicro: bigint;
  floatCfg: bigint;
  topupTinybar: bigint;
  microUsdPerHbar: bigint;
  trustee: string;
  owner: string;
  claims: WaterfallClaim[];
}) {
  const float = x.tinybarTotal < x.floatCfg ? x.tinybarTotal : x.floatCfg;
  const result = computeWaterfall({
    estate: { usdcMicro: x.usdcMicro, tinybar: x.tinybarTotal - float + x.topupTinybar },
    microUsdPerHbar: x.microUsdPerHbar,
    feeBps: FEE_BPS,
    feeCapMicro: FEE_CAP_MICRO,
    trustee: x.trustee,
    owner: x.owner,
    claims: x.claims
  });
  const owed: PayLine[] = [...result.lines];
  if (float > 0n) owed.push({ account: x.trustee, role: 'FLOAT', usdMicro: 0n, usdcMicro: 0n, tinybar: float });
  return { float, result, owed };
}

export type EstateBalances = { tinybar: bigint; usdcMicro: bigint };

/**
 * Balances to distribute. Once consent pins them, anything deposited later (a 1 tinybar griefing transfer, say)
 * stays in the estate as surplus instead of changing the consented waterfall; only a shortfall re-values.
 */
export function pinEstate(live: EstateBalances, pinned: EstateBalances | null) {
  if (!pinned || live.tinybar < pinned.tinybar || live.usdcMicro < pinned.usdcMicro) return { used: live, surplus: { tinybar: 0n, usdcMicro: 0n } };
  return { used: pinned, surplus: { tinybar: live.tinybar - pinned.tinybar, usdcMicro: live.usdcMicro - pinned.usdcMicro } };
}

/**
 * Values the estate and runs the waterfall. Read-only: used by the dry-run route and the close.
 * `microUsdPerHbar` and `estate` pin what a consent request was made at, so the consented hash stays reproducible.
 */
export async function prepareClose(k: Case, opts: { microUsdPerHbar?: bigint; estate?: EstateBalances | null } = {}) {
  const estate = k.estateAccount!;
  const ownerAccount = await ownerAccountOf(k);
  const [acct, usdc, price] = await Promise.all([
    getAccount(estate),
    tokenBalance(estate, USDC_TOKEN_ID),
    opts.microUsdPerHbar ? { microUsdPerHbar: opts.microUsdPerHbar, source: 'consent' as const } : hbarUsdMicro()
  ]);
  if (!acct) throw new Error(`estate ${estate} not on mirror`);
  const { used, surplus } = pinEstate({ tinybar: BigInt(acct.balance.balance), usdcMicro: usdc }, opts.estate ?? null);
  const tinybarTotal = used.tinybar;
  const turnover = (k.turnover ?? {}) as { estateFloatTinybar?: string };
  const floatCfg = isBigintString(turnover.estateFloatTinybar) ? BigInt(turnover.estateFloatTinybar) : ESTATE_INITIAL_TINYBAR;

  const auction = parseAuction(k.auction);
  // A failed auction refunded every bid: liquidation, no proceeds.
  const proceedsMicro = k.chapter === '11' && auction?.phase === 'SETTLED' && auction.graduated !== false ? BigInt(auction.proceedsMicro ?? '0') : 0n;
  // CCA proceeds (Sepolia, or Hedera EVM currency) sit with TRUSTEE; it credits the same USD in HBAR from its float (disclosed reconciliation line).
  const topupTinybar = (proceedsMicro * TINYBAR_PER_HBAR) / price.microUsdPerHbar;

  const claims = await prisma.claim.findMany({ where: { caseId: k.id, status: 'RULED', ruling: { in: ['ACCEPT', 'REDUCE'] } } });
  const wclaims = claims
    .filter((c) => isBigintString(c.allowedAtomic) && CLASS_ORDER.includes(c.cls as ClaimClass))
    .map((c) => ({
      id: c.id,
      account: c.claimant,
      cls: c.cls as ClaimClass,
      allowedMicro: c.asset === 'HBAR' ? tinybarToUsdMicro(BigInt(c.allowedAtomic!), price.microUsdPerHbar) : BigInt(c.allowedAtomic!)
    }));

  const { float, result, owed } = estateDistribution({
    tinybarTotal,
    usdcMicro: used.usdcMicro,
    floatCfg,
    topupTinybar,
    microUsdPerHbar: price.microUsdPerHbar,
    trustee: TRUSTEE.id,
    owner: ownerAccount,
    claims: wclaims
  });
  // One unpayable payee would fail the whole atomic batch on every retry; hold its share in escrow instead.
  const lines = escrowUnpayable(owed, await payeeVerdicts(owed, TRUSTEE.id), TRUSTEE.id);

  let nft: { agentId: bigint; from: Address; to: Address } | null = null;
  let nftSkipped: string | null = null;
  if (k.chapter === '11') {
    const to = k.successorEvm as Address | null;
    const unsafe = to ? await successorCheck(to, auction?.chain) : null;
    if (!to) nftSkipped = auction?.noWinnerReason ?? 'no winning bidder';
    else if (unsafe) nftSkipped = unsafe;
    else {
      const agentId = BigInt(k.agentId);
      const from = (await ownerOf(agentId)) as Address;
      if (from.toLowerCase() === to.toLowerCase()) nftSkipped = 'successor already owns the identity';
      else {
        const pre = await preflightIdentityTransfer(TRUSTEE.evm, from, to, agentId);
        if (pre.ok) nft = { agentId, from, to };
        else nftSkipped = `transferFrom would revert: ${pre.reason.slice(0, 160)}`;
      }
    }
  }
  const ser = serializeWaterfall(result);
  return { ownerAccount, price, estateBalances: used, surplus, proceedsMicro, topupTinybar, float, result, lines, waterfall: ser.json, waterfallHash: ser.hash, nft, nftSkipped };
}
export type Prepared = Awaited<ReturnType<typeof prepareClose>>;

const payoutLines = (p: Prepared): PayoutLine[] => p.lines.map((l) => ({ account: l.account, usdcMicro: l.usdcMicro, tinybar: l.tinybar }));
const planFor = (caseId: string, p: Prepared) =>
  planInners({
    caseId,
    tag: p.waterfallHash.slice(0, 12),
    lines: payoutLines(p),
    topupTinybar: p.topupTinybar,
    nftCalldata: p.nft ? transferFromCalldata(p.nft.from, p.nft.to, p.nft.agentId) : undefined
  });

/** JSON-safe dry run for GET /cases/:id/waterfall. */
export async function dryRun(caseId: string) {
  const k = await prisma.case.findUnique({ where: { id: caseId } });
  if (!k) return null;
  if (!k.estateAccount) return { caseId, status: k.status, eligible: false, reason: 'no estate account' };
  const reason = await ineligible(k);
  // A pending consent was asked at a pinned price; show the same valuation and hash.
  const bound = k.status === 'CONSENT' ? consentBinding((await latestConsentRequest(k.id))?.payload) : null;
  const p = await prepareClose(k, { microUsdPerHbar: bound?.microUsdPerHbar, estate: bound?.estate });
  const specs = planFor(k.id, p);
  return {
    caseId,
    status: k.status,
    chapter: k.chapter,
    eligible: reason === null,
    reason,
    estateUsd: fmtUsd(p.result.estateMicro),
    feeUsd: fmtUsd(p.result.feeMicro),
    consentRequired: (p.result.estateMicro > env.CONSENT_THRESHOLD_USD_MICRO || k.status === 'CONSENT') && !k.consentTs,
    microUsdPerHbar: p.price.microUsdPerHbar.toString(),
    priceSource: p.price.source,
    proceedsMicro: p.proceedsMicro.toString(),
    topupTinybar: p.topupTinybar.toString(),
    floatTinybar: p.float.toString(),
    surplus: { tinybar: p.surplus.tinybar.toString(), usdcMicro: p.surplus.usdcMicro.toString() },
    waterfallHash: p.waterfallHash,
    waterfall: p.waterfall,
    lines: p.lines.map((l) => ({
      account: l.account,
      role: l.role,
      claimId: l.claimId ?? null,
      usdMicro: l.usdMicro.toString(),
      usdcMicro: l.usdcMicro.toString(),
      tinybar: l.tinybar.toString(),
      escrowFor: l.escrowFor ?? null,
      escrowReason: l.escrowReason ?? null
    })),
    identity: p.nft ? { agentId: p.nft.agentId.toString(), from: p.nft.from, to: p.nft.to } : null,
    identitySkipped: p.nftSkipped,
    batch: { inners: specs.map((s) => s.kind), estimatedBytes: estimateBatchBytes(specs, payoutLines(p)) }
  };
}

const saveClose = (caseId: string, cs: CloseState, extra: Prisma.CaseUpdateManyMutationInput = {}) =>
  prisma.case.update({ where: { id: caseId }, data: { closeResult: cs as unknown as Prisma.InputJsonValue, ...extra } });

/** Back to the pre-close status so the close can be retried; the attempt is kept for the record. */
async function revert(k: Case, cs: CloseState, outerId: string | null, status: string, log: Log) {
  const attempts = [...cs.attempts, { outerId, status, at: new Date().toISOString() }];
  await prisma.case.updateMany({
    where: { id: k.id, status: 'CLOSING' },
    data: {
      status: cs.prevStatus,
      closeTxId: null,
      lastError: `CLOSE: ${status}`.slice(0, 300),
      closeResult: { ...cs, phase: 'FAILED', status, attempts } as unknown as Prisma.InputJsonValue
    }
  });
  log.warn({ caseId: k.id, outerId, status }, 'settlement close failed, reverted');
}

/** Money moved: write payouts and flip to CLOSED in one DB transaction, then docket and book. */
async function finalize(k: Case, cs: CloseState, outcome: BatchOutcome, log: Log) {
  const specs = cs.specs ?? [];
  const lines = cs.lines ?? [];
  const rows: Prisma.PayoutCreateManyInput[] = [];
  specs.forEach((s, i) => {
    if (s.kind !== 'PAYOUT') return;
    const inner = outcome.inners[i];
    for (const li of s.lines ?? []) {
      const l = lines[li]!;
      rows.push({ caseId: k.id, account: l.account, role: l.role, usdcAtomic: l.usdcMicro, tinybar: l.tinybar, batchTxId: outcome.outerId, innerTxId: inner?.txId ?? null, status: inner?.status ?? null });
    }
  });
  const next: CloseState = { ...cs, phase: 'FINALIZING', status: outcome.status, inners: outcome.inners };
  const closed = await prisma.$transaction(async (tx) => {
    const moved = await tx.case.updateMany({
      where: { id: k.id, status: 'CLOSING' },
      data: { status: 'CLOSED', closeTxId: outcome.outerId, lastError: null, closeResult: next as unknown as Prisma.InputJsonValue }
    });
    if (moved.count !== 1) return false;
    await tx.payout.createMany({ data: rows });
    await tx.enrollment.updateMany({ where: { id: k.enrollmentId }, data: { status: 'CLOSED' } });
    return true;
  });
  log.info({ caseId: k.id, outerId: outcome.outerId, payouts: rows.length }, 'settlement case closed');
  // AUDIT_TRAIL: record our own on-chain action; fire-and-forget, never blocks or fails this path.
  // Only the run that moved CLOSING -> CLOSED records it, so a repeated finalize cannot duplicate the trail.
  if (closed) for (const e of closeTrailEntries(k.id, cs, outcome)) trail(e);
  await finishClose(k.id, log);
}

/** Audit-trail entries for a finalized close: the batch, plus the identity transfer when one was planned. */
export function closeTrailEntries(caseId: string, cs: CloseState, outcome: BatchOutcome): TrailEvent[] {
  const batch: TrailEvent = { actor: 'TRUSTEE', action: 'BATCH_CLOSE', ref: caseId, txIds: [outcome.outerId, ...outcome.inners.map((i) => i.txId)], chain: 'hedera' };
  if (!cs.nft) return [batch];
  const nftTx = outcome.inners[(cs.specs ?? []).findIndex((s) => s.kind === 'NFT')]?.txId;
  return [batch, { actor: 'TRUSTEE', action: 'IDENTITY_TRANSFER', ref: caseId, txIds: [nftTx], chain: 'hedera' }];
}

// Envelope-inclusive HCS budget with headroom for docket()'s own fields.
const CLOSE_DOCKET_MAX = HCS_MAX_BYTES - 40;
const docketBytes = (caseId: string, payload: Record<string, unknown>) =>
  new TextEncoder().encode(JSON.stringify({ v: 1, schema: 'fiduciary.docket/1', caseId, type: 'CLOSE', ...payload, ts: new Date().toISOString() })).length;

/** CLOSE docket payload; lines collapse to a count when the whole HCS message would not fit. `currencyLabel` marks TEST CURRENCY proceeds. */
export function closeDocketPayload(caseId: string, cs: CloseState, currencyLabel?: string) {
  const wf = (cs.waterfall ?? {}) as { estateMicro?: string; feeMicro?: string; hbarDustTinybar?: string };
  const lines = cs.lines ?? [];
  const payload: Record<string, unknown> = {
    batchTxId: toMirrorTxId(cs.outerId ?? '') ?? cs.outerId,
    waterfallHash: cs.waterfallHash,
    estateMicro: wf.estateMicro,
    feeMicro: wf.feeMicro,
    dustTinybar: wf.hbarDustTinybar,
    microUsdPerHbar: cs.microUsdPerHbar,
    priceSource: cs.priceSource,
    topupTinybar: cs.topupTinybar,
    identity: cs.nft ? { agentId: cs.nft.agentId, to: cs.nft.to } : null,
    identitySkipped: cs.nftSkipped ?? null,
    // Spec 03 section 7: the transfer cleared agentWallet; the successor must set it again.
    successor: cs.nft ? successorCall(cs.nft.agentId, cs.nft.to) : null,
    lines: lines.map((l) => [l.account, l.role, l.usdcMicro, l.tinybar]),
    ...(currencyLabel ? { currencyLabel } : {})
  };
  if (docketBytes(caseId, payload) > CLOSE_DOCKET_MAX) {
    delete payload.lines;
    payload.lineCount = lines.length;
  }
  return payload;
}

/** Docket CLOSE and book the fee and reconciliation float. Idempotent; retried by the worker until DONE. */
export async function finishClose(caseId: string, log: Log) {
  const k = await prisma.case.findUniqueOrThrow({ where: { id: caseId } });
  const cs = parseClose(k.closeResult);
  if (k.status !== 'CLOSED' || cs?.phase !== 'FINALIZING' || !cs.outerId) return;
  const specs = cs.specs ?? [];
  const lines = cs.lines ?? [];
  const innerOf = (i: number) => toMirrorTxId(cs.inners?.[i]?.txId ?? '') ?? cs.inners?.[i]?.txId ?? null;
  const auction = parseAuction(k.auction);
  const payload = closeDocketPayload(caseId, cs, auctionCurrencyLabel(auction));
  await docket(caseId, 'CLOSE', payload);

  for (const [i, s] of specs.entries()) {
    const txId = innerOf(i);
    if (!txId) continue;
    if (s.kind === 'TOPUP' && cs.topupTinybar && cs.topupTinybar !== '0') {
      const a = parseAuction(k.auction);
      await bookEntry({
        type: 'COST',
        category: 'FLOAT',
        amountAtomic: cs.topupTinybar,
        asset: 'HBAR',
        counterparty: k.estateAccount ?? undefined,
        txId,
        note: proceedsNote(a)
      });
    }
    if (s.kind !== 'PAYOUT') continue;
    for (const li of s.lines ?? []) {
      const l = lines[li]!;
      if (l.role !== 'FEE') continue;
      if (l.usdcMicro !== '0') await bookEntry({ type: 'REVENUE', category: 'TRUSTEE_FEE', amountAtomic: l.usdcMicro, asset: 'USDC', counterparty: k.estateAccount ?? undefined, txId });
      if (l.tinybar !== '0') await bookEntry({ type: 'REVENUE', category: 'TRUSTEE_FEE', amountAtomic: l.tinybar, asset: 'HBAR', counterparty: k.estateAccount ?? undefined, txId: `${txId}:hbar` });
    }
  }
  await saveClose(caseId, { ...cs, phase: 'DONE' });
  log.info({ caseId }, 'settlement close docketed and booked');
}

/** Resolves a CLOSING case after a crash or an unanswered submit, using the mirror as the source of truth. */
export async function reconcileClosing(k: Case, log: Log) {
  const cs = parseClose(k.closeResult);
  if (k.status !== 'CLOSING' || !cs) return;
  if (cs.phase === 'BUILDING' || !cs.outerId) return revert(k, cs, null, 'NOT_SUBMITTED', log);
  const m = await mirrorBatch(cs.outerId, 1);
  if (m) {
    const outcome: BatchOutcome = {
      outerId: cs.outerId,
      status: m.status,
      inners: (cs.innerIds ?? []).map((id) => ({ txId: id, status: m.inners.find((r) => r.txId === id)?.status ?? 'NOT_EXECUTED' }))
    };
    return m.status === 'SUCCESS' ? finalize(k, cs, outcome, log) : revert(k, cs, cs.outerId, m.status, log);
  }
  if (cs.submittedAt && Date.now() - Date.parse(cs.submittedAt) > SUBMIT_EXPIRY_MS) return revert(k, cs, cs.outerId, 'NOT_ON_MIRROR', log);
}

/**
 * Close a case in one HIP-551 batch, or move it to CONSENT when the estate is above the threshold.
 * Every transition is an updateMany guarded on the expected status.
 */
export async function closeCase(caseId: string, log: Log, opts: { manual?: boolean } = {}): Promise<CloseResult> {
  const r = await withLock(`settle:${caseId}`, async (): Promise<CloseResult> => {
    const k = await prisma.case.findUnique({ where: { id: caseId } });
    if (!k) return { status: 'NOT_ELIGIBLE', reason: 'case not found' };
    if (k.status === 'CLOSING') {
      await reconcileClosing(k, log);
      return { status: 'PENDING' };
    }
    const reason = await ineligible(k);
    if (reason) return { status: 'NOT_ELIGIBLE', reason };
    const req = k.status === 'CONSENT' ? await latestConsentRequest(k.id) : null;
    const bound = consentBinding(req?.payload);
    const gated = await requestConsentIfNeeded(k, req, bound, log);
    if (gated) return gated;
    return submitBatch(k, bound, log, opts);
  });
  return r ?? { status: 'BUSY' };
}

type ConsentRequest = Awaited<ReturnType<typeof latestConsentRequest>>;
type Binding = ReturnType<typeof consentBinding>;

/** A result when the close must wait on (or re-ask for) owner consent; null when it may proceed. */
async function requestConsentIfNeeded(k: Case, req: ConsentRequest, bound: Binding, log: Log): Promise<CloseResult | null> {
  const threshold = env.CONSENT_THRESHOLD_USD_MICRO;
  const p = await prepareClose(k, { microUsdPerHbar: bound?.microUsdPerHbar, estate: bound?.estate });
  // Consent covers one exact waterfall; if the estate fell short of the pinned balances, or claims or the owner moved, ask again.
  if (bound && p.waterfallHash !== bound.hash) return rerequestConsent(k, bound.hash, p.waterfallHash, log);
  // Once requested, consent stays required even if a price move drops the estate under the threshold.
  if ((p.result.estateMicro > threshold || k.status === 'CONSENT') && !k.consentTs) {
    const amounts = { estateMicro: p.result.estateMicro.toString(), thresholdMicro: threshold.toString() };
    if (k.status !== 'CONSENT') {
      const moved = await prisma.case.updateMany({ where: { id: k.id, status: k.status }, data: { status: 'CONSENT', lastError: null } });
      if (moved.count !== 1) return { status: 'BUSY' };
      await requestConsent(k.id, p);
      return { status: 'CONSENT_REQUESTED', ...amounts };
    }
    // Our clock vs consensus time: start the search a minute early; the payer check carries the proof.
    const since = Math.floor((req?.createdAt.getTime() ?? Date.now()) / 1000) - 60;
    const c = await findConsent(k.id, p.ownerAccount, since, log);
    if (!c) return { status: 'AWAITING_CONSENT', ...amounts };
    await prisma.case.updateMany({ where: { id: k.id, status: 'CONSENT', consentTs: null }, data: { consentTs: c.ts } });
    await docket(k.id, 'NOTE', { event: 'CONSENT_RECEIVED', consensusTs: c.ts, payer: c.payer, seq: c.seq });
  }
  return null;
}

/** Locks the case to CLOSING, builds and submits the batch, then finalizes or reverts on its outcome. */
async function submitBatch(k: Case, bound: Binding, log: Log, opts: { manual?: boolean }): Promise<CloseResult> {
  const prev = parseClose(k.closeResult);
  // Each failed batch still pays inner fees: the worker stops after a few, an admin can push again.
  if ((prev?.attempts.length ?? 0) >= MAX_CLOSE_ATTEMPTS && !opts.manual) {
    return { status: 'NOT_ELIGIBLE', reason: `close failed ${prev!.attempts.length} times; retry via POST /chapter/cases/:id/close` };
  }
  let cs: CloseState = { phase: 'BUILDING', prevStatus: k.status, attempts: prev?.attempts ?? [] };
  const locked = await prisma.case.updateMany({
    where: { id: k.id, status: k.status },
    data: { status: 'CLOSING', closeResult: cs as unknown as Prisma.InputJsonValue }
  });
  if (locked.count !== 1) return { status: 'BUSY' };
  const closing = { ...k, status: 'CLOSING' };

  let outerId: string | null = null;
  try {
    // Re-value inside the lock: balances may have moved since the check above.
    const p = await prepareClose(k, { microUsdPerHbar: bound?.microUsdPerHbar, estate: bound?.estate });
    if (bound && p.waterfallHash !== bound.hash) throw new Error('waterfall changed since consent was requested');
    await docketCloseNotes(k, p);
    const lines = payoutLines(p);
    const specs = planFor(k.id, p);
    const identityContract = await identityContractId();
    const built = await buildCloseBatch({
      client: TRUSTEE.client,
      batchKey: TRUSTEE.key,
      trustee: TRUSTEE.id,
      estate: k.estateAccount!,
      usdcTokenId: USDC_TOKEN_ID,
      identityContract,
      lines,
      specs
    });
    outerId = built.outerId;
    cs = submittedState(cs, p, specs, built, new Date().toISOString());
    await saveClose(k.id, cs, { closeTxId: built.outerId });
    const outcome = await executeBatch(TRUSTEE.client, built, mirrorInnerStatuses);
    if (outcome.status !== 'SUCCESS') {
      await revert(closing, cs, outcome.outerId, outcome.status, log);
      return { status: 'FAILED', outerId: outcome.outerId, error: outcome.status };
    }
    await finalize(closing, cs, outcome, log);
    return { status: 'CLOSED', outerId: outcome.outerId, inners: outcome.inners, successor: p.nft ? successorNote(p.nft.agentId.toString(), p.nft.to) : null };
  } catch (e) {
    // Precheck rejections and pre-submit errors moved nothing; anything else may have reached consensus.
    if (cs.phase === 'BUILDING' || e instanceof PrecheckStatusError) {
      await revert(closing, cs, outerId, errMsg(e), log);
      return { status: 'FAILED', outerId, error: errMsg(e) };
    }
    await prisma.case.update({ where: { id: k.id }, data: { lastError: `CLOSE pending: ${errMsg(e)}` } });
    log.error({ caseId: k.id, outerId, err: errMsg(e) }, 'settlement close outcome unknown; reconciler will resolve');
    return { status: 'PENDING' };
  }
}

/** Pre-submit NOTEs: retained surplus, escrowed payouts, excluded unruled claims, a skipped identity transfer. */
async function docketCloseNotes(k: Case, p: Prepared) {
  if (p.surplus.tinybar > 0n || p.surplus.usdcMicro > 0n) {
    await docket(k.id, 'NOTE', { event: 'ESTATE_SURPLUS_RETAINED', tinybar: p.surplus.tinybar.toString(), usdcMicro: p.surplus.usdcMicro.toString() });
  }
  const escrowed = p.lines.filter((l) => l.role === 'ESCROW');
  if (escrowed.length) {
    await docket(k.id, 'NOTE', {
      event: 'PAYOUT_ESCROWED',
      trustee: TRUSTEE.id,
      lines: escrowed.slice(0, 8).map((l) => [l.escrowFor, l.claimId ?? null, l.usdcMicro.toString(), l.tinybar.toString(), l.escrowReason]),
      count: escrowed.length
    });
  }
  // Unruled claims should not survive DECIDED; they are left out of the waterfall, on the record.
  const unruled = await prisma.claim.findMany({ where: { caseId: k.id, status: { in: ['FILED', 'MANUAL'] } }, select: { id: true, status: true } });
  if (unruled.length) {
    await docket(k.id, 'NOTE', { event: 'UNRULED_CLAIMS_EXCLUDED', claims: unruled.slice(0, 20).map((c) => [c.id, c.status]), count: unruled.length });
  }
  if (k.chapter === '11' && p.nftSkipped) await docket(k.id, 'NOTE', { event: 'IDENTITY_TRANSFER_SKIPPED', reason: p.nftSkipped });
}

/** The SUBMITTED close state persisted before the batch goes out; the reconciler and finishClose read only this. */
export function submittedState(
  cs: CloseState,
  p: Pick<Prepared, 'waterfall' | 'waterfallHash' | 'lines' | 'topupTinybar' | 'price' | 'nft' | 'nftSkipped' | 'surplus'>,
  specs: ReturnType<typeof planInners>,
  built: { outerId: string; innerIds: string[]; bytes: number },
  submittedAt: string
): CloseState {
  return {
    ...cs,
    phase: 'SUBMITTED',
    outerId: built.outerId,
    innerIds: built.innerIds,
    specs: specs.map((s) => ({ kind: s.kind, lines: s.kind === 'PAYOUT' ? s.lines : undefined, memo: s.memo })),
    waterfall: p.waterfall,
    waterfallHash: p.waterfallHash,
    lines: p.lines.map((l) => ({
      account: l.account,
      role: l.role,
      claimId: l.claimId ?? null,
      usdcMicro: l.usdcMicro.toString(),
      tinybar: l.tinybar.toString(),
      ...(l.escrowFor ? { escrowFor: l.escrowFor, escrowReason: l.escrowReason } : {})
    })),
    topupTinybar: p.topupTinybar.toString(),
    microUsdPerHbar: p.price.microUsdPerHbar.toString(),
    priceSource: p.price.source,
    nft: p.nft ? { agentId: p.nft.agentId.toString(), from: p.nft.from, to: p.nft.to } : null,
    nftSkipped: p.nftSkipped,
    ...(p.surplus.tinybar > 0n || p.surplus.usdcMicro > 0n ? { surplusTinybar: p.surplus.tinybar.toString(), surplusUsdcMicro: p.surplus.usdcMicro.toString() } : {}),
    bytes: built.bytes,
    submittedAt
  };
}

const latestConsentRequest = (caseId: string) =>
  prisma.docketEvent.findFirst({ where: { caseId, type: 'CONSENT_REQUEST' }, orderBy: { createdAt: 'desc' } });

/** Hash, pinned price and pinned estate from a CONSENT_REQUEST; null before consent was bound, estate null on older rows. */
function consentBinding(payload: unknown) {
  const hash = consentRequestHash(payload);
  const microUsdPerHbar = consentRequestPrice(payload);
  return hash && microUsdPerHbar ? { hash, microUsdPerHbar, estate: consentRequestEstate(payload) } : null;
}

/** Dockets a CONSENT_REQUEST bound to this waterfall (hash) and the price it was valued at. */
async function requestConsent(caseId: string, p: Prepared) {
  await docket(caseId, 'CONSENT_REQUEST', {
    estateMicro: p.result.estateMicro.toString(),
    thresholdMicro: env.CONSENT_THRESHOLD_USD_MICRO.toString(),
    waterfallHash: p.waterfallHash,
    microUsdPerHbar: p.price.microUsdPerHbar.toString(),
    estateTinybar: p.estateBalances.tinybar.toString(),
    estateUsdcMicro: p.estateBalances.usdcMicro.toString(),
    owner: p.ownerAccount,
    consentTopicId: env.HCS_CONSENT_TOPIC_ID ?? null,
    message: consentMessage(caseId, p.waterfallHash)
  });
}

/** The consented waterfall no longer reproduces: drop any consent and ask again at today's valuation. */
async function rerequestConsent(k: Case, was: string, now: string, log: Log): Promise<CloseResult> {
  const moved = await prisma.case.updateMany({ where: { id: k.id, status: 'CONSENT' }, data: { consentTs: null, lastError: null } });
  if (moved.count !== 1) return { status: 'BUSY' };
  const fresh = await prepareClose(k);
  await docket(k.id, 'NOTE', { event: 'WATERFALL_CHANGED', consentedHash: was, currentHash: now });
  await requestConsent(k.id, fresh);
  log.info({ caseId: k.id, was, now: fresh.waterfallHash }, 'settlement consent re-requested');
  return { status: 'CONSENT_REQUESTED', estateMicro: fresh.result.estateMicro.toString(), thresholdMicro: env.CONSENT_THRESHOLD_USD_MICRO.toString() };
}

let identityId: string | null = null;
async function identityContractId() {
  if (identityId) return identityId;
  const c = await mirror<{ contract_id: string }>(`/api/v1/contracts/${ERC8004_IDENTITY}`);
  if (!c?.contract_id) throw new Error('identity registry not on mirror');
  identityId = c.contract_id;
  return identityId;
}

/** TEST CURRENCY label for a Hedera auction paid in a test token; undefined otherwise (Sepolia unchanged). */
export function auctionCurrencyLabel(a: AuctionState | null) {
  return a?.chain === 'hedera' && a.currency?.kind === 'TEST' ? testCurrencyLabel(a.currency.symbol ?? 'token') : undefined;
}

/** Ledger note for the TOPUP that credits CCA proceeds held by TRUSTEE. */
export function proceedsNote(a: AuctionState | null) {
  const sweep = a?.settle?.sweepCurrencyTx ?? 'n/a';
  if (a?.chain !== 'hedera') return `estate credit for ${a?.proceedsMicro ?? '?'} micro-USDC CCA proceeds held by TRUSTEE on Sepolia (sweep ${sweep})`;
  const label = auctionCurrencyLabel(a);
  return `estate credit for ${a.proceedsMicro ?? '?'} micro-USD of ${a.currency?.symbol ?? '?'} CCA proceeds held by TRUSTEE on Hedera (sweep ${sweep})${label ? `; ${label}` : ''}`;
}
