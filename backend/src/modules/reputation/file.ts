import { keccak256, toBytes, type Hex } from 'viem';
import { env, HEDERA_CHAIN_ID } from '../../config/main-config.ts';
import { AUDITOR } from '../../lib/hedera/operators.ts';
import { FEEDBACK_TAG1, FEEDBACK_TAG2 } from '../../lib/evm/erc8004.ts';
import { AGENT_REGISTRY, publicHttpsHost } from '../discovery/identity.ts';
import { auditSource } from '../audit/constants.ts';

export type FeedbackFileInput = {
  auditId: string;
  agentId: string;
  value: number;
  endpoint: string | null;
  payer: string;
  feeTxId: string;
  opinion: string;
  reportSha256: string;
  createdAt: Date;
};

const base = (publicUrl: string) => publicUrl.replace(/\/$/, '');

export const feedbackFileUrl = (auditId: string, publicUrl = env.PUBLIC_URL) => `${base(publicUrl)}/feedback/${auditId}.json`;

/** Why feedback must not be posted from this host, or null. Feedback is permanent, so only a public https URI qualifies. */
export const feedbackSkipReason = (publicUrl = env.PUBLIC_URL) =>
  publicHttpsHost(publicUrl) ? null : `PUBLIC_URL ${publicUrl} is not a public https host, so the feedbackURI would not resolve`;

/** ERC-8004 score: the arm's-length revenue share as a whole percent. */
export const feedbackValue = (armsLengthShare: number | null | undefined) => Math.max(0, Math.min(100, Math.round(100 * (armsLengthShare ?? 0))));

/**
 * EIP-8004 off-chain feedback file, serialized once; the stored string is what is served and hashed.
 * The x402 fee is a native Hedera transfer, so proofOfPayment carries Hedera account and transaction ids.
 */
export function buildFeedbackFile(p: FeedbackFileInput, publicUrl = env.PUBLIC_URL): string {
  const paid = auditSource(p.feeTxId) === 'PAID';
  return JSON.stringify({
    agentRegistry: AGENT_REGISTRY,
    agentId: Number(p.agentId),
    clientAddress: `eip155:${HEDERA_CHAIN_ID}:${AUDITOR.evm}`,
    createdAt: p.createdAt.toISOString(),
    value: p.value,
    valueDecimals: 0,
    tag1: FEEDBACK_TAG1,
    tag2: FEEDBACK_TAG2,
    ...(p.endpoint ? { endpoint: p.endpoint } : {}),
    ...(paid ? { proofOfPayment: { fromAddress: p.payer, toAddress: AUDITOR.id, chainId: String(HEDERA_CHAIN_ID), txHash: p.feeTxId } } : {}),
    audit: { id: p.auditId, url: `${base(publicUrl)}/audit/${p.auditId}`, opinion: p.opinion, reportSha256: p.reportSha256 },
  });
}

/** feedbackHash: keccak256 over the UTF-8 bytes served at the feedbackURI. */
export const feedbackHash = (file: string): Hex => keccak256(toBytes(file));
