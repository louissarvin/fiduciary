import type { TopicMessage } from './hedera.ts';

/** Owner consent to a voluntary petition. Superset of the lead's and chapter-core's shapes; `petition` is the HCS sequence number. */
export const petitionConsent = (agent: string, petition: number) => ({ t: 'CONSENT', agent, decision: 'PETITION', approve: true, petition });

/** Owner approval of a large close, bound to the waterfall the CONSENT_REQUEST committed to. */
export const closeConsent = (caseId: string, waterfallHash?: string | null) => ({ caseId, decision: 'CLOSE', approve: true, ...(waterfallHash && { waterfallHash }) });

/** Owner binding the ERC-8004 identity to the desk account; Fiduciary checks the payer is the NFT owner's account. */
export const enrollConsent = (agent: string, agentId: string) => ({ t: 'CONSENT', decision: 'ENROLL', agent, agentId, approve: true });

type CaseEvent = { type?: unknown; hcsSeq?: unknown; payload?: { waterfallHash?: unknown } | null };
export type ConsentRequestRef = { docketTopicId: string | null; hcsSeq: number | null; waterfallHash: string | null };

/** Latest CONSENT_REQUEST in a GET /chapter/cases/:id body, or null when the case has none. */
export function latestConsentRequest(data: { events?: CaseEvent[]; docketTopicId?: unknown } | null): ConsentRequestRef | null {
  const reqs = (data?.events ?? []).filter((e) => e.type === 'CONSENT_REQUEST');
  const last = reqs[reqs.length - 1];
  if (!last) return null;
  const h = last.payload?.waterfallHash;
  return {
    docketTopicId: typeof data?.docketTopicId === 'string' ? data.docketTopicId : null,
    hcsSeq: typeof last.hcsSeq === 'number' ? last.hcsSeq : null,
    waterfallHash: typeof h === 'string' && h ? h : null,
  };
}

/** waterfallHash from the on-chain docket message, only if TRUSTEE posted it for this case. */
export function docketWaterfallHash(m: TopicMessage, caseId: string, trustee: string): string | null {
  if (m.payer_account_id !== trustee) return null;
  try {
    const d = JSON.parse(Buffer.from(m.message, 'base64').toString('utf8')) as { caseId?: unknown; type?: unknown; waterfallHash?: unknown };
    return d.caseId === caseId && d.type === 'CONSENT_REQUEST' && typeof d.waterfallHash === 'string' ? d.waterfallHash : null;
  } catch {
    return null;
  }
}

/** HCS sequence number of the latest PETITION posted by the agent itself, or null. */
export function latestPetitionSeq(msgs: TopicMessage[], agent: string): number | null {
  let seq: number | null = null;
  for (const m of msgs) {
    if (m.payer_account_id !== agent) continue;
    try {
      const e = JSON.parse(Buffer.from(m.message, 'base64').toString('utf8')) as { type?: string };
      if (e.type === 'PETITION') seq = m.sequence_number;
    } catch {
      // not a ledger message
    }
  }
  return seq;
}
