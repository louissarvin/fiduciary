// Pure chapter rules; no I/O so they can be table-tested.

export const MISSED_HEARTBEAT_INTERVALS = 3;
export const MIN_RUNWAY_HOURS = 12;
export const RELATED_SUBORDINATE_SCORE = 80;
export const MIN_GOING_CONCERN_MICRO = 1_000_000n; // below $1 an auction is not worth running; liquidate
export const ESTATE_INITIAL_TINYBAR = 50_000_000n; // 0.5 HBAR from TRUSTEE, excluded from the estate's distributable value
export const TURNOVER_HBAR_FLOAT_TINYBAR = 100_000_000n; // 1 HBAR left with the agent for its own fees

export const NOTICE_GRACE_SEC_DEFAULT = 86_400;
export const MAX_DOWNTIME_GAPS = 32;

export type Trigger = 'REVOKED' | 'VOLUNTARY' | 'INSOLVENT' | 'MISSED_HEARTBEATS';
/** ISSUE: ACTIVE -> NOTICE. LIFT: NOTICE -> ACTIVE. HOLD: stay in NOTICE. */
export type NoticeAction = 'ISSUE' | 'LIFT' | 'HOLD' | null;
/** A stretch when our own trigger worker did not run. */
export type Gap = { fromSec: number; toSec: number };

export type TriggerInput = {
  nowSec: number;
  heartbeatEverySec: number;
  enrolledAtSec: number;
  /** Latest agent-paid heartbeat (HEARTBEATS topic or ledger HEARTBEAT). */
  lastHeartbeatSec: number | null;
  /** False while the HEARTBEATS scan lags the mirror head: silence is then unproven. */
  heartbeatsCurrent: boolean;
  allowances: { hbarExpected: boolean; usdcExpected: boolean; hbarPresent: boolean; usdcPresent: boolean };
  /** Allowance spends by TRUSTEE make rows disappear too; only count as revoked if we never pulled. */
  pulled: boolean;
  petition: { tsSec: number; hcsSeq: number } | null;
  /** Owner-paid CONSENT at or after the petition. */
  consent: { tsSec: number; txId: string | null } | null;
  runwayHours: number | null;
  insolvent: boolean;
  /** Set while the enrollment is in NOTICE; consent is an owner-paid PETITION consent at or after the notice. */
  notice?: { atSec: number; graceSec: number; consent: { tsSec: number; txId: string | null } | null } | null;
  /** Our own downtime; never counted as agent silence. */
  downtime?: Gap[];
};

export type TriggerResult = { trigger: Trigger | null; reasons: string[]; awaitingConsent: boolean; notice: NoticeAction };

/**
 * Highest-priority trigger first: revocation is a race, so it beats everything. Silence alone only
 * issues a NOTICE; a case follows after the grace if the agent is insolvent or its owner consents.
 */
export function evaluateTriggers(i: TriggerInput): TriggerResult {
  const none = (notice: NoticeAction, awaitingConsent: boolean, reasons: string[] = []): TriggerResult => ({ trigger: null, reasons, awaitingConsent, notice });
  const revoked: string[] = [];
  if (!i.pulled) {
    if (i.allowances.hbarExpected && !i.allowances.hbarPresent) revoked.push('HBAR');
    if (i.allowances.usdcExpected && !i.allowances.usdcPresent) revoked.push('USDC');
  }
  if (revoked.length) return { trigger: 'REVOKED', reasons: [`${revoked.join(' and ')} allowance to trustee no longer on mirror`], awaitingConsent: false, notice: null };

  const awaitingConsent = !!i.petition && !i.consent;
  if (i.petition && i.consent && i.consent.tsSec >= i.petition.tsSec) {
    return { trigger: 'VOLUNTARY', reasons: [`petition #${i.petition.hcsSeq} with owner consent`], awaitingConsent: false, notice: null };
  }

  const n = i.notice ?? null;
  const graceOver = !!n && i.nowSec >= n.atSec + n.graceSec;
  const beatSinceNotice = !!n && i.lastHeartbeatSec !== null && i.lastHeartbeatSec >= n.atSec;
  const unanswered = n && !beatSinceNotice ? [`no heartbeat since notice at ${n.atSec}; ${n.graceSec}s grace ended`] : [];

  const insolvency: string[] = [];
  if (i.runwayHours !== null && i.runwayHours < MIN_RUNWAY_HOURS) insolvency.push(`runway ${i.runwayHours}h below ${MIN_RUNWAY_HOURS}h`);
  if (i.insolvent) insolvency.push('free cash below prepaid liability plus payables');
  if (insolvency.length) {
    if (graceOver && unanswered.length && i.heartbeatsCurrent) return { trigger: 'MISSED_HEARTBEATS', reasons: [...unanswered, ...insolvency], awaitingConsent, notice: null };
    return { trigger: 'INSOLVENT', reasons: insolvency, awaitingConsent, notice: null };
  }

  // A heartbeat we have seen is proof of life even while the scan lags.
  if (beatSinceNotice) return none('LIFT', awaitingConsent, [`heartbeat at ${i.lastHeartbeatSec} after notice`]);
  if (!i.heartbeatsCurrent) return none(n ? 'HOLD' : null, awaitingConsent);

  if (n) {
    if (!graceOver) return none('HOLD', awaitingConsent);
    // Solvent on chain: silence alone never seizes; the owner must consent.
    if (n.consent && n.consent.tsSec >= n.atSec) {
      return { trigger: 'MISSED_HEARTBEATS', reasons: [...unanswered, 'solvent; owner consented'], awaitingConsent: false, notice: null };
    }
    return none('HOLD', true, [...unanswered, 'solvent; awaiting owner consent']);
  }

  const since = i.lastHeartbeatSec ?? i.enrolledAtSec;
  const silent = i.nowSec - since - overlapSec(since, i.nowSec, i.downtime ?? []);
  if (silent > i.heartbeatEverySec * MISSED_HEARTBEAT_INTERVALS) {
    return none('ISSUE', awaitingConsent, [`no heartbeat for ${silent}s (${MISSED_HEARTBEAT_INTERVALS} x ${i.heartbeatEverySec}s)`]);
  }
  return none(null, awaitingConsent);
}

/** Seconds of [from, to] covered by gaps; gaps never overlap each other. */
export function overlapSec(from: number, to: number, gaps: Gap[]) {
  let s = 0;
  for (const g of gaps) s += Math.max(0, Math.min(to, g.toSec) - Math.max(from, g.fromSec));
  return s;
}

/** Records a gap when the previous trigger tick is more than one heartbeat interval old. */
export function recordTick(gaps: Gap[], prevSec: number | null, nowSec: number, everySec: number): Gap[] {
  if (prevSec === null || nowSec - prevSec <= everySec) return gaps;
  return [...gaps, { fromSec: prevSec, toSec: nowSec }].slice(-MAX_DOWNTIME_GAPS);
}

/** Pull min(balance, allowance); HBAR keeps a fee float on the agent. No partial fills exist, so never ask for more. */
export function planTurnover(i: { hbarBalance: bigint; hbarAllowance: bigint; usdcBalance: bigint; usdcAllowance: bigint; floatTinybar?: bigint }) {
  const spareHbar = i.hbarBalance - (i.floatTinybar ?? TURNOVER_HBAR_FLOAT_TINYBAR);
  const tinybar = clampPos(min(spareHbar, i.hbarAllowance));
  const usdcAtomic = clampPos(min(i.usdcBalance, i.usdcAllowance));
  return { tinybar, usdcAtomic };
}

export type Risk = 'LOW' | 'MEDIUM' | 'HIGH';

/** Premortem grade: HIGH meets a Chapter trigger, MEDIUM is within 3x of one. */
export function premortemRisk(i: { runwayHours: number | null; freeCashAtomic: bigint; owedAtomic: bigint; foreignOrInvalid: number }): Risk {
  if (i.freeCashAtomic < 0n) return 'HIGH';
  if (i.runwayHours !== null && i.runwayHours < MIN_RUNWAY_HOURS) return 'HIGH';
  if (i.runwayHours !== null && i.runwayHours < MIN_RUNWAY_HOURS * 3) return 'MEDIUM';
  if (i.owedAtomic > 0n && i.freeCashAtomic * 2n < i.owedAtomic) return 'MEDIUM';
  if (i.foreignOrInvalid > 0) return 'MEDIUM';
  return 'LOW';
}

const min = (a: bigint, b: bigint) => (a < b ? a : b);
const clampPos = (a: bigint) => (a > 0n ? a : 0n);

type Json = Record<string, unknown> | null;

/** HEARTBEATS body: `{a|agent, runwayHours?}`; a named agent must equal the network payer. */
export function parseHeartbeat(body: Json, payer: string): { runwayHours: number | null } | null {
  if (!body) return null;
  const named = body.a ?? body.agent;
  if (named !== undefined && named !== payer) return null;
  const r = body.runwayHours;
  return { runwayHours: typeof r === 'number' && Number.isFinite(r) && r >= 0 ? r : null };
}

/**
 * Petition consent on CONSENT: `{t:"CONSENT", agent, petition?}` or `{agent, decision:"PETITION", approve:true, petition?}`.
 * Close consents (`{caseId, decision:"CLOSE"}`) never match. Payer is checked by the caller.
 */
export function isPetitionConsent(body: Json, agent: string, petitionSeq: number): boolean {
  if (!body || (body.agent ?? body.account) !== agent) return false;
  if (body.approve === false) return false;
  if (body.decision !== undefined && body.decision !== 'PETITION') return false;
  const tagged = (body.t ?? body.type) === 'CONSENT';
  const decided = body.decision === 'PETITION' && body.approve === true;
  if (!tagged && !decided) return false;
  return body.petition === undefined || body.petition === null || Number(body.petition) === petitionSeq;
}

/** Owner consent to open a case on an agent in NOTICE: a petition consent naming no petition number. */
export function isNoticeConsent(body: Json, agent: string): boolean {
  return !!body && (body.petition ?? null) === null && isPetitionConsent(body, agent, 0);
}
