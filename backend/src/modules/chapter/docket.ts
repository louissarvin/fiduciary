import { env } from '../../config/main-config.ts';
import { prisma, Prisma } from '../../lib/prisma.ts';
import type { Enrollment } from '../../../prisma/generated/client.ts';
import { TRUSTEE } from '../../lib/hedera/operators.ts';
import { publish } from '../../lib/hedera/hcs.ts';
import { trail } from '../../lib/hedera/auditTrail.ts';

export type DocketType = 'OPEN' | 'TURNOVER' | 'CLAIM' | 'RULING' | 'DECISION' | 'AUCTION' | 'CONSENT_REQUEST' | 'CLOSE' | 'NOTE';

/**
 * Posts one docket message to DOCKETS (TRUSTEE submit key) and mirrors it to the DB.
 * Payload must stay under ~900 bytes after the envelope; put detail in the DB and link by id.
 */
export async function docket(caseId: string, type: DocketType, payload: Record<string, unknown>) {
  let hcs: { txId: string; seq: number } | null = null;
  if (env.HCS_DOCKETS_TOPIC_ID) {
    hcs = await publish(TRUSTEE, env.HCS_DOCKETS_TOPIC_ID, { v: 1, schema: 'fiduciary.docket/1', caseId, type, ...payload, ts: new Date().toISOString() });
    // AUDIT_TRAIL: record our own on-chain action; fire-and-forget, never blocks or fails this path.
    trail({ actor: 'TRUSTEE', action: 'DOCKET_ENTRY', ref: caseId, txIds: [hcs.txId], chain: 'hedera' });
  }
  return prisma.docketEvent.create({
    data: { caseId, type, payload: payload as Prisma.InputJsonValue, hcsSeq: hcs?.seq ?? null, txId: hcs?.txId ?? null },
  });
}

/**
 * Pre-case NOTICE or NOTICE_LIFTED on DOCKETS (caseId null): public, timestamped notice before any seizure.
 * The enrollment row is the source of truth; this only publishes it.
 */
export async function noticeDocket(e: Pick<Enrollment, 'id' | 'account' | 'agentId'>, type: 'NOTICE' | 'NOTICE_LIFTED', payload: Record<string, unknown>) {
  if (!env.HCS_DOCKETS_TOPIC_ID) return null;
  const hcs = await publish(TRUSTEE, env.HCS_DOCKETS_TOPIC_ID, { v: 1, schema: 'fiduciary.docket/1', caseId: null, type, enrollmentId: e.id, account: e.account, agentId: e.agentId, ...payload, ts: new Date().toISOString() });
  // AUDIT_TRAIL: record our own on-chain action; fire-and-forget, never blocks or fails this path.
  trail({ actor: 'TRUSTEE', action: 'DOCKET_ENTRY', ref: e.id, txIds: [hcs.txId], chain: 'hedera' });
  return hcs;
}
