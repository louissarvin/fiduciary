import { z } from 'zod';
import { env } from '../../config/main-config.ts';
import { prisma } from '../../lib/prisma.ts';
import { messageTimestamp } from '../../lib/hedera/hcs.ts';
import { accountByEvm } from '../../lib/hedera/mirror.ts';
import { maxTs } from '../../lib/hedera/scan.ts';
import { ownerOf } from '../../lib/evm/erc8004.ts';
import { closeConsents } from '../chapter/consents.ts';
import { errMsg, type Log } from '../chapter/lock.ts';

// Large closes wait for an owner-paid CONSENT message on HCS (research/19 section 5.4): the network
// verified the payer's signature, so payer == the identity owner's account at close time is the proof.

const ConsentBody = z.object({ caseId: z.string(), decision: z.literal('CLOSE'), approve: z.literal(true), waterfallHash: z.string().max(128).optional() });

export const consentMessage = (caseId: string, waterfallHash?: string) => ({ caseId, decision: 'CLOSE' as const, approve: true as const, ...(waterfallHash && { waterfallHash }) });

// Without a docket consensus time, our own write time minus clock skew bounds the request.
const NO_HCS_SKEW_SEC = 5;

export type ConsentRequest = { waterfallHash: string | null; consensusTs: string | null; createdAt: Date };

/** Latest CONSENT_REQUEST: its hash (null for requests docketed before hashes) and when it reached consensus. */
export async function latestConsentRequest(caseId: string): Promise<ConsentRequest | null> {
  const req = await prisma.docketEvent.findFirst({ where: { caseId, type: 'CONSENT_REQUEST' }, orderBy: { createdAt: 'desc' }, select: { payload: true, hcsSeq: true, createdAt: true } });
  if (!req) return null;
  const h = (req.payload as { waterfallHash?: unknown } | null)?.waterfallHash;
  const consensusTs = env.HCS_DOCKETS_TOPIC_ID && req.hcsSeq !== null ? await messageTimestamp(env.HCS_DOCKETS_TOPIC_ID, req.hcsSeq, 2) : null;
  return { waterfallHash: typeof h === 'string' && h ? h : null, consensusTs, createdAt: req.createdAt };
}

/** Earliest consensus time a consent may have: never before the latest request, so a re-docket voids older consents. */
export function consentFloor(sinceSec: number, req: Pick<ConsentRequest, 'consensusTs' | 'createdAt'> | null) {
  const caller = `${Math.max(0, Math.floor(sinceSec))}.000000000`;
  if (!req) return caller;
  const request = req.consensusTs ?? `${Math.max(0, Math.floor(req.createdAt.getTime() / 1000) - NO_HCS_SKEW_SEC)}.000000000`;
  return maxTs(caller, request);
}

/** True when the body approves this case and, if the request carried a waterfall hash, the same hash. */
export function matchesClose(body: unknown, caseId: string, waterfallHash: string | null) {
  const r = ConsentBody.safeParse(body);
  if (!r.success || r.data.caseId !== caseId) return false;
  return waterfallHash === null || r.data.waterfallHash === waterfallHash;
}

type OwnerDeps = { ownerOf: (agentId: bigint) => Promise<string>; accountByEvm: (evm: string) => Promise<string | null> };

/** Hedera account of ownerOf(agentId) right now; the enrollment's cached account only when the NFT has not moved. */
export async function currentOwnerAccount(agentId: string, cached: { owner: string; ownerAccount: string | null } | null, deps: OwnerDeps = { ownerOf, accountByEvm }) {
  const evm = (await deps.ownerOf(BigInt(agentId))).toLowerCase();
  if (cached?.ownerAccount && cached.owner.toLowerCase() === evm) return cached.ownerAccount;
  return deps.accountByEvm(evm);
}

const silent: Log = { info: () => {}, warn: () => {}, error: () => {} };

/**
 * First consent paid by the identity's current owner, at or after both `sinceSec` and the latest
 * CONSENT_REQUEST, matching its hash. `ownerAccount` from the caller is only cross-checked.
 */
export async function findConsent(caseId: string, ownerAccount: string, sinceSec: number, log: Log = silent) {
  if (!env.HCS_CONSENT_TOPIC_ID) throw new Error('HCS_CONSENT_TOPIC_ID not configured');
  const k = await prisma.case.findUnique({ where: { id: caseId }, select: { agentId: true, enrollmentId: true } });
  if (!k) return null;
  const e = await prisma.enrollment.findUnique({ where: { id: k.enrollmentId }, select: { owner: true, ownerAccount: true } });
  let owner: string | null;
  try {
    owner = await currentOwnerAccount(k.agentId, e);
  } catch (err) {
    log.warn({ caseId, err: errMsg(err) }, 'close consent: owner lookup failed, retrying next tick');
    return null;
  }
  if (!owner) {
    log.warn({ caseId }, 'close consent: identity owner has no Hedera account');
    return null;
  }
  if (owner !== ownerAccount) log.warn({ caseId, owner, callerOwner: ownerAccount }, 'close consent: owner changed, matching the current owner');
  const req = await latestConsentRequest(caseId);
  const rows = await closeConsents(caseId, owner, consentFloor(sinceSec, req), log);
  const hit = rows.find((m) => matchesClose(m.body, caseId, req?.waterfallHash ?? null));
  return hit ? { ts: hit.ts, seq: hit.seq, payer: hit.payer } : null;
}
