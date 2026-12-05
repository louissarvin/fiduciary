import type { FastifyBaseLogger } from 'fastify';
import { env } from './config.ts';
import { petitionReason, runway, type Position } from './books.ts';
import { balances, publish, type Operator } from './hedera.ts';
import type { Ledger } from './ledger.ts';
import type { Store } from './store.ts';

export type Desk = { store: Store; ledger: Ledger; op: Operator; unitAtomic: bigint; log: Pick<FastifyBaseLogger, 'info' | 'warn' | 'error'> };

export async function position(d: Desk): Promise<Position & { usdcAtomic: bigint }> {
  const b = await balances(d.op.id);
  return {
    cashAtomic: b.hbarTinybars,
    usdcAtomic: b.usdcAtomic,
    prepaidAtomic: d.store.prepaidAtomic(d.unitAtomic),
    payablesAtomic: d.store.unpaidPayables(),
    burnPerDayAtomic: d.store.burnPerDay(),
  };
}

/** HEARTBEAT on the ledger and on Fiduciary's HEARTBEATS topic; files PETITION once when the rule trips. */
export async function tick(d: Desk) {
  const p = await position(d);
  const { runwayHours } = runway(p);
  const hbSeq = d.store.enqueue({
    type: 'HEARTBEAT',
    usdcAtomic: p.usdcAtomic.toString(),
    hbarTinybars: p.cashAtomic.toString(),
    prepaidLiabilityAtomic: p.prepaidAtomic.toString(),
    payablesAtomic: p.payablesAtomic.toString(),
    burnPerDayAtomic: p.burnPerDayAtomic.toString(),
    runwayHours,
  });
  const ledgerTxId = await d.ledger.sent(hbSeq);

  // Fiduciary authenticates this by the mirror's payer_account_id, not by the JSON.
  const seq = d.store.next('fiduciary_hb_seq');
  const fid = await publish(d.op, env.HEARTBEATS_TOPIC_ID, JSON.stringify({ agent: d.op.id, seq, runwayHours }));
  d.log.info({ runwayHours, ledgerTxId, heartbeatTxId: fid.txId }, 'heartbeat');

  const reason = petitionReason(p, env.PETITION_RUNWAY_HOURS);
  if (!reason || d.store.get('petition_seq')) return { runwayHours, ledgerTxId, heartbeatTxId: fid.txId, petitionTxId: null };
  const petitionTxId = await petition(d, reason, runwayHours);
  return { runwayHours, ledgerTxId, heartbeatTxId: fid.txId, petitionTxId };
}

export async function petition(d: Desk, reason: string, runwayHours: number, chapter: '7' | '11' | 'auto' = 'auto') {
  const seq = d.store.db.transaction(() => {
    const s = d.store.enqueue({ type: 'PETITION', chapter, reason: reason.slice(0, 400), runwayHours });
    d.store.set('petition_seq', String(s));
    return s;
  })();
  const txId = await d.ledger.sent(seq);
  d.log.warn({ reason, runwayHours, txId }, 'PETITION filed');
  return txId;
}
