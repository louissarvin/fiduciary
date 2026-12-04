import type { Case, Claim, DocketEvent, Enrollment, Payout } from '../../../prisma/generated/client.ts';
import { publicCode } from '../settlement/state.ts';

type CaseRow = Case & { claims: Claim[]; events: DocketEvent[]; payouts: Payout[] };

const DECISION_KEYS = ['chapter', 'liquidationValueUsd', 'goingConcernValueUsd', 'auctionFloorUsd', 'supply', 'rationale', 'overrides', 'model', 'decidedAt'] as const;
const CLOSE_KEYS = ['phase', 'outerId', 'waterfall', 'waterfallHash', 'lines', 'inners', 'topupTinybar', 'microUsdPerHbar', 'priceSource', 'nft', 'nftSkipped', 'surplusTinybar', 'surplusUsdcMicro', 'submittedAt'] as const;

const obj = (v: unknown) => (v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : null);
const pick = (v: Record<string, unknown>, keys: readonly string[]) => Object.fromEntries(keys.filter((k) => k in v).map((k) => [k, v[k]]));
const omit = (v: Record<string, unknown>, keys: string[]) => Object.fromEntries(Object.entries(v).filter(([k]) => !keys.includes(k)));

export const DETAIL_CAP = 200;

/** Takes rows queried newest first with `take: cap + 1`; returns the newest `cap` oldest first and whether more exist. */
export function newestCapped<T>(desc: T[], cap = DETAIL_CAP) {
  return { rows: desc.slice(0, cap).reverse(), truncated: desc.length > cap };
}

/** Enrollment with the end of its missed-heartbeat grace while in NOTICE. */
export function publicEnrollment(e: Enrollment, graceSec: number) {
  const graceEndsAt = e.status === 'NOTICE' && e.noticeAt ? new Date(e.noticeAt.getTime() + graceSec * 1000) : null;
  return { ...e, graceEndsAt };
}

/** Public case view: no internal error text, raw decision inputs or model reasoning. */
export function publicCase(k: CaseRow) {
  const { lastError, decision, auction, turnover, closeResult, claims, ...rest } = k;
  const d = obj(decision);
  const cr = obj(closeResult);
  const a = obj(auction);
  const t = obj(turnover);
  const pull = obj(t?.pull);
  return {
    ...rest,
    stalled: lastError !== null,
    decision: d && pick(d, DECISION_KEYS),
    auction: a && omit(a, ['error']),
    turnover: t && (pull ? { ...t, pull: omit(pull, ['error']) } : t),
    // A failed close stores the raw SDK/RPC error as its status.
    closeResult: cr && {
      ...pick(cr, CLOSE_KEYS),
      ...('status' in cr && { status: publicCode(cr.status) }),
      ...(Array.isArray(cr.attempts) && { attempts: cr.attempts.map((a) => ({ outerId: obj(a)?.outerId ?? null, status: publicCode(obj(a)?.status), at: obj(a)?.at ?? null })) }),
    },
    claims: claims.map(({ reasoning: _r, attempts: _a, ...c }) => c),
  };
}
