import { createPublicClient, createWalletClient, defineChain, http, parseAbi, parseEventLogs, type Address } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { env, ERC8004_IDENTITY, HEDERA_CHAIN_ID } from './config.ts';

// viem's hederaTestnet lacks multicall3; it is deployed at the canonical address.
export const hederaTestnet = defineChain({
  id: HEDERA_CHAIN_ID,
  name: 'Hedera Testnet',
  nativeCurrency: { name: 'HBAR', symbol: 'HBAR', decimals: 18 },
  rpcUrls: { default: { http: [env.HEDERA_RPC_URL] } },
  contracts: { multicall3: { address: '0xcA11bde05977b3631167028862bE2a173976CA11' } },
});

export const identityAbi = parseAbi([
  'function register(string agentURI) returns (uint256 agentId)',
  'function ownerOf(uint256 tokenId) view returns (address)',
  'function approve(address to, uint256 tokenId)',
  'function getApproved(uint256 tokenId) view returns (address)',
  'function tokenURI(uint256 tokenId) view returns (string)',
  'event Registered(uint256 indexed agentId, string agentURI, address indexed owner)',
]);

export const hederaPublic = createPublicClient({ chain: hederaTestnet, transport: http(env.HEDERA_RPC_URL, { retryCount: 3 }) });

const hex = (k: string) => (k.startsWith('0x') ? k : `0x${k}`) as `0x${string}`;
// Do not lower the fee multiplier: the relay rejects maxFeePerGas below eth_gasPrice.
export const ownerWallet = createWalletClient({
  account: privateKeyToAccount(hex(env.HAIKU_OWNER_PRIVATE_KEY)),
  chain: hederaTestnet,
  transport: http(env.HEDERA_RPC_URL),
});

/** Owner mints the identity NFT; agentId comes from the Registered event (ids start at 0). */
export async function registerAgent(agentURI: string) {
  const { request } = await hederaPublic.simulateContract({
    account: ownerWallet.account,
    address: ERC8004_IDENTITY,
    abi: identityAbi,
    functionName: 'register',
    args: [agentURI],
  });
  const hash = await ownerWallet.writeContract(request);
  const rc = await hederaPublic.waitForTransactionReceipt({ hash, timeout: 90_000 });
  if (rc.status !== 'success') throw new Error(`register reverted ${hash}`);
  const ev = parseEventLogs({ abi: identityAbi, logs: rc.logs, eventName: 'Registered' })[0];
  if (!ev) throw new Error(`no Registered event in ${hash}`);
  return { agentId: ev.args.agentId, hash };
}

export async function approveIdentity(to: Address, agentId: bigint) {
  const { request } = await hederaPublic.simulateContract({
    account: ownerWallet.account,
    address: ERC8004_IDENTITY,
    abi: identityAbi,
    functionName: 'approve',
    args: [to, agentId],
  });
  const hash = await ownerWallet.writeContract(request);
  const rc = await hederaPublic.waitForTransactionReceipt({ hash, timeout: 90_000 });
  if (rc.status !== 'success') throw new Error(`approve reverted ${hash}`);
  return hash;
}

export const getApproved = (agentId: bigint) =>
  hederaPublic.readContract({ address: ERC8004_IDENTITY, abi: identityAbi, functionName: 'getApproved', args: [agentId] });
export const ownerOf = (agentId: bigint) =>
  hederaPublic.readContract({ address: ERC8004_IDENTITY, abi: identityAbi, functionName: 'ownerOf', args: [agentId] });
