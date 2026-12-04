import { encodeFunctionData, parseAbi, type Address, type Hex } from 'viem';
import { ERC8004_IDENTITY, ERC8004_REPUTATION } from '../../config/main-config.ts';
import { auditorHedera, hederaPublic } from './clients.ts';

export const identityAbi = parseAbi([
  'function ownerOf(uint256 tokenId) view returns (address)',
  'function getApproved(uint256 tokenId) view returns (address)',
  'function getAgentWallet(uint256 agentId) view returns (address)',
  'function tokenURI(uint256 tokenId) view returns (string)',
  'function transferFrom(address from, address to, uint256 tokenId)',
]);
export const reputationAbi = parseAbi([
  'function giveFeedback(uint256 agentId, int128 value, uint8 valueDecimals, string tag1, string tag2, string endpoint, string feedbackURI, bytes32 feedbackHash)',
  'function getSummary(uint256 agentId, address[] clients, string tag1, string tag2) view returns (uint64 count, int128 summaryValue, uint8 summaryValueDecimals)',
]);

export const ownerOf = (agentId: bigint) =>
  hederaPublic.readContract({ address: ERC8004_IDENTITY, abi: identityAbi, functionName: 'ownerOf', args: [agentId] });

export const getApproved = (agentId: bigint) =>
  hederaPublic.readContract({ address: ERC8004_IDENTITY, abi: identityAbi, functionName: 'getApproved', args: [agentId] });

/** ERC-8004 payment address; set only with the wallet's signature and cleared on every transfer. */
export const getAgentWallet = (agentId: bigint) =>
  hederaPublic.readContract({ address: ERC8004_IDENTITY, abi: identityAbi, functionName: 'getAgentWallet', args: [agentId] });

export const FEEDBACK_TAG1 = 'audit';
export const FEEDBACK_TAG2 = 'fiduciary';

/**
 * AUDITOR posts audit feedback. Reverts if AUDITOR owns or operates the agent (self-feedback).
 * `hash` is keccak256 of the exact bytes served at `uri` (EIP-8004 Reputation Registry).
 */
export async function giveAuditFeedback(p: { agentId: bigint; value: number; endpoint: string; uri: string; hash: Hex }) {
  // Feedback is permanent: a non-https URI can never resolve for anyone else.
  if (!p.uri.startsWith('https://')) throw new Error(`refusing non-https feedbackURI ${p.uri}`);
  const { request } = await hederaPublic.simulateContract({
    account: auditorHedera.account,
    address: ERC8004_REPUTATION,
    abi: reputationAbi,
    functionName: 'giveFeedback',
    args: [p.agentId, BigInt(p.value), 0, FEEDBACK_TAG1, FEEDBACK_TAG2, p.endpoint, p.uri, p.hash],
  });
  const hash = await auditorHedera.writeContract(request);
  const rc = await hederaPublic.waitForTransactionReceipt({ hash, timeout: 60_000 });
  if (rc.status !== 'success') throw new Error(`giveFeedback reverted ${hash}`);
  return hash;
}

export const transferFromCalldata = (from: Address, to: Address, agentId: bigint) =>
  encodeFunctionData({ abi: identityAbi, functionName: 'transferFrom', args: [from, to, agentId] });

/** eth_call the identity transfer as TRUSTEE before putting it in a batch. */
export async function preflightIdentityTransfer(trustee: Address, from: Address, to: Address, agentId: bigint) {
  try {
    await hederaPublic.call({ account: trustee, to: ERC8004_IDENTITY, data: transferFromCalldata(from, to, agentId) });
    return { ok: true as const };
  } catch (e) {
    return { ok: false as const, reason: (e as Error).message.split('\n')[0] };
  }
}

/** ERC-8004 agentURI; resolves to the registration file (often a base64 data: URI). */
export const tokenUri = (agentId: bigint) =>
  hederaPublic.readContract({ address: ERC8004_IDENTITY, abi: identityAbi, functionName: 'tokenURI', args: [agentId] });

/** Count and mean of non-revoked feedback from `clients`; the registry reverts on an empty client list. */
export const reputationSummary = (agentId: bigint, clients: readonly Address[], tag1 = '', tag2 = '') =>
  hederaPublic.readContract({ address: ERC8004_REPUTATION, abi: reputationAbi, functionName: 'getSummary', args: [agentId, clients, tag1, tag2] });
