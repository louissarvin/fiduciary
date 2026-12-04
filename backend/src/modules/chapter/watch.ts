import { z } from 'zod';
import { env, USDC_TOKEN_ID } from '../../config/main-config.ts';
import { prisma, Prisma } from '../../lib/prisma.ts';
import { TRUSTEE } from '../../lib/hedera/operators.ts';
import { accountByEvm, cryptoAllowances, getAccount, tokenAllowances, tokenBalance, type TopicMessage } from '../../lib/hedera/mirror.ts';
import { scanIsCurrent, scanTopic, tsNanos } from '../../lib/hedera/scan.ts';
import { ownerOf } from '../../lib/evm/erc8004.ts';
import { hbarUsdMicro, TINYBAR_PER_HBAR, tinybarToUsdMicro } from '../../lib/pricing.ts';
import type { Enrollment } from '../../../prisma/generated/client.ts';
import { solvency, tsSec, type LedgerFold } from '../ledger-fold/fold.ts';
import { foldTopic, LedgerBehindError } from '../ledger-fold/cursor.ts';
import { evaluateTriggers, NOTICE_GRACE_SEC_DEFAULT, parseHeartbeat, recordTick, type Gap, type Trigger, type TriggerResult } from './policy.ts';
import { findNoticeConsent, findPetitionConsent } from './consents.ts';
import { WATCHED } from './claims.ts';
import { noticeDocket } from './docket.ts';
import { withLock, type Log } from './lock.ts';

const nowSec = () => Math.floor(Date.now() / 1000);
const parse = (text: string): Record<string, unknown> | null => {
  try {
    const v = JSON.parse(text);
    return v && typeof v === 'object' ? v : null;
  } catch {
    return null;
  }
};

const HEARTBEAT_SCAN_PAGES = 50;
// MISSED_HEARTBEATS only fires when the heartbeat scan reached the mirror head this recently.
export const HEARTBEAT_SCAN_MAX_LAG_SEC = 300;
export const NOTICE_GRACE_SEC = z.coerce.number().int().positive().default(NOTICE_GRACE_SEC_DEFAULT).parse(process.env.NOTICE_GRACE_SEC);

let lastTickSec: number | null = null;
let downtime: Gap[] = [];

/**
 * Call at the start of each trigger tick. Our own sleep or restart must not read as agent silence
 * (agents on the same host slept too); the first tick after start resumes from the last caught-up heartbeat scan.
 */
export async function noteTriggerTick(now = nowSec()) {
  if (lastTickSec === null && env.HCS_HEARTBEATS_TOPIC_ID) {
    const row = await prisma.scanCursor.findUnique({ where: { topicId: env.HCS_HEARTBEATS_TOPIC_ID }, select: { caughtUpAt: true } });
    if (row?.caughtUpAt) lastTickSec = Math.floor(row.caughtUpAt.getTime() / 1000);
  }
  downtime = recordTick(downtime, lastTickSec, now, env.HEARTBEAT_EVERY_SEC);
  lastTickSec = now;
}

/** Applies the newest heartbeat per watched agent in a page; replays are no-ops. */
async function applyHeartbeats(msgs: TopicMessage[]) {
  const payers = [...new Set(msgs.map((m) => m.payer_account_id))];
  const active = await prisma.enrollment.findMany({ where: { status: { in: [...WATCHED] }, account: { in: payers } }, select: { id: true, account: true, lastHeartbeatTs: true } });
  if (!active.length) return 0;
  const byAccount = new Map(active.map((e) => [e.account, e]));
  const latest = new Map<string, { ts: string; runwayHours: number | null }>();
  for (const m of msgs) {
    if (!byAccount.has(m.payer_account_id)) continue;
    const hb = parseHeartbeat(parse(Buffer.from(m.message, 'base64').toString('utf8')), m.payer_account_id);
    if (hb) latest.set(m.payer_account_id, { ts: m.consensus_timestamp, runwayHours: hb.runwayHours });
  }
  for (const [account, hb] of latest) {
    const e = byAccount.get(account)!;
    if (e.lastHeartbeatTs && tsNanos(e.lastHeartbeatTs) >= tsNanos(hb.ts)) continue;
    await prisma.enrollment.update({ where: { id: e.id }, data: { lastHeartbeatTs: hb.ts, ...(hb.runwayHours !== null && { lastRunwayHours: hb.runwayHours }) } });
  }
  return latest.size;
}

/** Before any cursor exists, resume where the old per-enrollment scan would have started. */
async function heartbeatStart() {
  const active = await prisma.enrollment.findMany({ where: { status: { in: [...WATCHED] } }, select: { lastHeartbeatTs: true, createdAt: true } });
  const ts = active.map((e) => e.lastHeartbeatTs ?? `${Math.floor(e.createdAt.getTime() / 1000)}.000000000`);
  return ts.length ? ts.reduce((a, b) => (tsNanos(b) < tsNanos(a) ? b : a)) : `${nowSec()}.000000000`;
}

/**
 * Reads HEARTBEATS forward from a persisted cursor, bounded per tick. Authorship is the network
 * payer, not the JSON (research/19 section 4.1); junk advances the cursor like anything else.
 */
export async function scanHeartbeats(log: Log) {
  const topic = env.HCS_HEARTBEATS_TOPIC_ID;
  if (!topic) return null;
  let agents = 0;
  const r = await withLock(`scan:${topic}`, () =>
    scanTopic(topic, { maxPages: HEARTBEAT_SCAN_PAGES, initialTs: heartbeatStart, onPage: async (msgs) => void (agents += await applyHeartbeats(msgs)) }),
  );
  if (r && !r.caughtUp) log.warn({ topic, pages: r.pages, lastTs: r.lastTs }, 'heartbeat scan behind mirror head; MISSED_HEARTBEATS paused');
  if (agents) log.info({ agents }, 'chapter heartbeats');
  return r;
}

/** False while the heartbeat scan is behind, so a stalled scanner never reads as a silent agent. */
export const heartbeatScanCurrent = () => (env.HCS_HEARTBEATS_TOPIC_ID ? scanIsCurrent(env.HCS_HEARTBEATS_TOPIC_ID, HEARTBEAT_SCAN_MAX_LAG_SEC) : Promise.resolve(true));

/** Hedera account of the identity owner; re-resolved because the NFT may have moved since enrollment. */
async function ownerAccountOf(e: Enrollment) {
  try {
    const owner = (await ownerOf(BigInt(e.agentId))).toLowerCase();
    if (owner === e.owner.toLowerCase() && e.ownerAccount) return e.ownerAccount;
    return await accountByEvm(owner);
  } catch {
    return e.ownerAccount;
  }
}

/** All cash the agent holds (HBAR + USDC), valued in the ledger's asset at the Chainlink/mirror rate. */
export async function ledgerBalance(account: string, asset: 'USDC' | 'HBAR') {
  const [acct, usdc, { microUsdPerHbar }] = await Promise.all([getAccount(account), tokenBalance(account, USDC_TOKEN_ID), hbarUsdMicro()]);
  const tinybar = BigInt(acct?.balance.balance ?? 0);
  if (asset === 'USDC') return usdc + tinybarToUsdMicro(tinybar, microUsdPerHbar);
  return microUsdPerHbar > 0n ? tinybar + (usdc * TINYBAR_PER_HBAR) / microUsdPerHbar : tinybar;
}

const LEDGER_FOLD_PAGES = 50;

/** Complete fold of the agent's ledger; throws LedgerBehindError (logged by every caller) until the persisted fold reaches the mirror head. */
export async function foldAgentLedger(account: string, ledgerTopicId: string) {
  const r = await foldTopic(ledgerTopicId, account, { maxPages: LEDGER_FOLD_PAGES });
  if (!r.caughtUp) throw new LedgerBehindError(ledgerTopicId, r.lastTs);
  return r.fold;
}

export type Evaluation = TriggerResult & {
  fold: Pick<LedgerFold, 'prepaidLiabilityAtomic' | 'payablesAtomic' | 'runwayHours' | 'asset' | 'issues'>;
  freeCashAtomic: string;
  lastHeartbeatTs: string | null;
  caseId: string | null;
  noticeAt: Date | null;
  graceEndsAt: Date | null;
};

const secTs = (d: Date) => `${Math.floor(d.getTime() / 1000)}.000000000`;

/** Gathers trigger inputs for one ACTIVE or NOTICE enrollment from the mirror; issues or lifts a notice, or opens a case. */
export async function evaluateEnrollment(e: Enrollment, log: Log): Promise<Evaluation> {
  const fold = await foldAgentLedger(e.account, e.ledgerTopicId);
  const [balance, hbarRows, usdcRows, heartbeatsCurrent] = await Promise.all([
    ledgerBalance(e.account, fold.asset),
    cryptoAllowances(e.account, TRUSTEE.id),
    tokenAllowances(e.account, TRUSTEE.id, USDC_TOKEN_ID),
    heartbeatScanCurrent(),
  ]);
  const sol = solvency(fold, balance);

  // Freshest heartbeat wins, whether on the shared topic or the agent's own ledger.
  const ledgerHb = fold.lastHeartbeat;
  const useLedger = !!ledgerHb && (!e.lastHeartbeatTs || tsNanos(ledgerHb.ts) > tsNanos(e.lastHeartbeatTs));
  const lastHeartbeatTs = useLedger ? ledgerHb!.ts : e.lastHeartbeatTs;
  const runwayHours = useLedger ? ledgerHb!.runwayHours : e.lastRunwayHours;

  const now = nowSec();
  const noticeAt = e.status === 'NOTICE' ? (e.noticeAt ?? e.updatedAt) : null;
  const graceOver = !!noticeAt && now >= Math.floor(noticeAt.getTime() / 1000) + NOTICE_GRACE_SEC;
  let consent: { tsSec: number; txId: string | null } | null = null;
  let noticeConsent: { tsSec: number; txId: string | null } | null = null;
  if (fold.petition || graceOver) {
    const owner = await ownerAccountOf(e);
    if (!owner) log.warn({ enrollment: e.id }, 'chapter: owner has no Hedera account, consent impossible');
    else {
      if (fold.petition) consent = await findPetitionConsent(e.account, owner, fold.petition);
      if (graceOver) noticeConsent = await findNoticeConsent(e.account, owner, secTs(noticeAt!));
    }
  }

  const result = evaluateTriggers({
    nowSec: now,
    heartbeatEverySec: env.HEARTBEAT_EVERY_SEC,
    enrolledAtSec: Math.floor(e.createdAt.getTime() / 1000),
    lastHeartbeatSec: lastHeartbeatTs ? tsSec(lastHeartbeatTs) : null,
    heartbeatsCurrent,
    allowances: {
      hbarExpected: BigInt(e.hbarAllowance) > 0n,
      usdcExpected: BigInt(e.usdcAllowance) > 0n,
      hbarPresent: hbarRows.some((a) => a.spender === TRUSTEE.id && a.amount > 0),
      usdcPresent: usdcRows.some((a) => a.spender === TRUSTEE.id && a.amount > 0),
    },
    pulled: false,
    petition: fold.petition ? { tsSec: tsSec(fold.petition.ts), hcsSeq: fold.petition.hcsSeq } : null,
    consent,
    runwayHours,
    insolvent: sol.insolvent,
    notice: noticeAt && { atSec: Math.floor(noticeAt.getTime() / 1000), graceSec: NOTICE_GRACE_SEC, consent: noticeConsent },
    downtime,
  });

  if (useLedger) await prisma.enrollment.update({ where: { id: e.id }, data: { lastHeartbeatTs, lastRunwayHours: runwayHours } });

  let caseId: string | null = null;
  let notice = noticeAt;
  if (result.notice === 'ISSUE' || result.notice === 'LIFT') {
    notice = await applyNotice(e, result.notice, result.reasons, log);
  }
  if (result.trigger) {
    const detail = {
      reasons: result.reasons,
      petition: fold.petition,
      consentTxId: consent?.txId ?? null,
      noticeAt: noticeAt?.toISOString() ?? null,
      noticeConsentTxId: result.trigger === 'MISSED_HEARTBEATS' ? (noticeConsent?.txId ?? null) : null,
      runwayHours,
      lastHeartbeatTs,
      ...sol,
      asset: fold.asset,
      prepaidLiabilityAtomic: fold.prepaidLiabilityAtomic,
      payablesAtomic: fold.payablesAtomic,
    };
    caseId = await openCase(e, result.trigger, detail);
    if (caseId) log.info({ caseId, account: e.account, trigger: result.trigger }, 'chapter case opened');
  }
  return {
    ...result,
    fold: { prepaidLiabilityAtomic: fold.prepaidLiabilityAtomic, payablesAtomic: fold.payablesAtomic, runwayHours: fold.runwayHours, asset: fold.asset, issues: fold.issues.slice(0, 10) },
    freeCashAtomic: sol.freeCashAtomic,
    lastHeartbeatTs,
    caseId,
    noticeAt: notice,
    graceEndsAt: notice && !caseId ? new Date(notice.getTime() + NOTICE_GRACE_SEC * 1000) : null,
  };
}

/** ACTIVE <-> NOTICE, guarded by the current status; publishes only on a real transition. Returns the new noticeAt. */
async function applyNotice(e: Enrollment, action: 'ISSUE' | 'LIFT', reasons: string[], log: Log): Promise<Date | null> {
  const at = new Date();
  const issue = action === 'ISSUE';
  const moved = await prisma.enrollment.updateMany({
    where: { id: e.id, status: issue ? 'ACTIVE' : 'NOTICE' },
    data: issue ? { status: 'NOTICE', noticeAt: at } : { status: 'ACTIVE', noticeAt: null },
  });
  if (moved.count !== 1) return issue ? null : e.noticeAt;
  const graceEndsAt = new Date(at.getTime() + NOTICE_GRACE_SEC * 1000);
  log.info({ enrollment: e.id, account: e.account, action, reasons }, issue ? 'chapter notice issued' : 'chapter notice lifted');
  // Best effort: the row is the notice; a failed publish must not undo or block it.
  await noticeDocket(e, issue ? 'NOTICE' : 'NOTICE_LIFTED', issue ? { noticeAt: at.toISOString(), graceEndsAt: graceEndsAt.toISOString(), reason: reasons[0] ?? null } : { reason: reasons[0] ?? null }).catch(
    (err: unknown) => log.error({ enrollment: e.id, err: (err as Error).message }, 'chapter notice docket publish failed'),
  );
  return issue ? at : null;
}

/** ACTIVE or NOTICE -> IN_CASE and the case row in one transaction; a second caller gets null. */
export async function openCase(e: Enrollment, trigger: Trigger, detail: Record<string, unknown>) {
  return prisma.$transaction(async (tx) => {
    const moved = await tx.enrollment.updateMany({
      where: { id: e.id, status: { in: [...WATCHED] } },
      data: { status: 'IN_CASE', ...(trigger === 'REVOKED' && { revokedAt: new Date() }) },
    });
    if (moved.count !== 1) return null;
    const c = await tx.case.create({
      data: { enrollmentId: e.id, account: e.account, agentId: e.agentId, trigger, triggerDetail: detail as Prisma.InputJsonValue, status: 'OPEN' },
    });
    return c.id;
  });
}
