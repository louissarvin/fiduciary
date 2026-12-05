/**
 * HAIKU_OWNER posts to Fiduciary's CONSENT topic; Fiduciary checks the payer is the identity NFT owner.
 * Usage: bun scripts/consent.ts petition [petitionSeq]   (HCS sequence number; default: latest PETITION on the ledger)
 *        bun scripts/consent.ts close <caseId>          (binds the waterfallHash of the case's latest CONSENT_REQUEST)
 *        bun scripts/consent.ts enroll [agentId]        (default: agentId from out/demo-state.json)
 */
import { env } from '../src/config.ts';
import { closeConsent, docketWaterfallHash, enrollConsent, latestConsentRequest, latestPetitionSeq, petitionConsent } from '../src/consent.ts';
import { hashscanTx, makeOperator, mirror, publish, topicMessages, type TopicMessage } from '../src/hedera.ts';
import { ownerOf } from '../src/evm.ts';
import { loadState, say } from './lib.ts';

const usage = () => {
  console.error('usage: bun scripts/consent.ts petition [petitionSeq] | close <caseId> | enroll [agentId]');
  process.exit(1);
};

/** The waterfall hash the owner is asked to approve, read from the case and confirmed on the DOCKETS topic. */
async function requestedHash(caseId: string) {
  const res = await fetch(`${env.FIDUCIARY_URL}/chapter/cases/${caseId}`, { signal: AbortSignal.timeout(10_000) });
  if (!res.ok) throw new Error(`case ${caseId}: HTTP ${res.status}`);
  const req = latestConsentRequest(((await res.json()) as { data?: Parameters<typeof latestConsentRequest>[0] }).data ?? null);
  if (!req) throw new Error(`case ${caseId} has no CONSENT_REQUEST yet`);
  if (!req.waterfallHash) return null; // request predates waterfall hashes
  if (req.docketTopicId && req.hcsSeq !== null) {
    const m = await mirror<TopicMessage>(`/api/v1/topics/${req.docketTopicId}/messages/${req.hcsSeq}`);
    const onChain = m && docketWaterfallHash(m, caseId, env.TRUSTEE_ACCOUNT_ID);
    if (onChain !== req.waterfallHash) throw new Error(`CONSENT_REQUEST hash ${req.waterfallHash} does not match docket ${req.docketTopicId}#${req.hcsSeq} (${onChain ?? 'not found'})`);
  }
  return req.waterfallHash;
}

async function message(mode: string | undefined, arg: string | undefined) {
  if (mode === 'close') {
    if (!arg || !/^[A-Za-z0-9_-]{1,64}$/.test(arg)) usage();
    // Fiduciary matches the payer against the owner at close time; a consent from a former owner is ignored.
    const agentId = loadState().agentId as string | undefined;
    if (agentId && (await ownerOf(BigInt(agentId))).toLowerCase() !== owner.evm.toLowerCase()) throw new Error(`HAIKU_OWNER no longer owns agent ${agentId}; its consent would not count`);
    return closeConsent(arg!, await requestedHash(arg!));
  }
  if (mode === 'enroll') {
    const agentId = arg ?? (loadState().agentId as string | undefined);
    if (!agentId || !/^\d{1,30}$/.test(agentId)) usage();
    return enrollConsent(env.HAIKU_DESK_ACCOUNT_ID, agentId!);
  }
  if (mode !== 'petition') return usage();
  if (arg !== undefined) {
    if (!/^[1-9]\d{0,9}$/.test(arg)) usage();
    return petitionConsent(env.HAIKU_DESK_ACCOUNT_ID, Number(arg));
  }
  if (!env.HAIKU_LEDGER_TOPIC_ID) throw new Error('HAIKU_LEDGER_TOPIC_ID is not set');
  const seq = latestPetitionSeq(await topicMessages(env.HAIKU_LEDGER_TOPIC_ID), env.HAIKU_DESK_ACCOUNT_ID);
  if (seq === null) throw new Error(`no PETITION from ${env.HAIKU_DESK_ACCOUNT_ID} on ${env.HAIKU_LEDGER_TOPIC_ID}`);
  return petitionConsent(env.HAIKU_DESK_ACCOUNT_ID, seq);
}

const [mode, arg] = process.argv.slice(2);
const owner = makeOperator(env.HAIKU_OWNER_ACCOUNT_ID, env.HAIKU_OWNER_PRIVATE_KEY);
try {
  const body = await message(mode, arg);
  const r = await publish(owner, env.CONSENT_TOPIC_ID, JSON.stringify(body));
  say('CONSENT posted', { topic: env.CONSENT_TOPIC_ID, payer: owner.id, body, ...r, hashscan: hashscanTx(r.txId) });
} catch (e) {
  console.error(`consent failed: ${(e as Error).message}`);
  process.exitCode = 1;
} finally {
  owner.client.close();
}
