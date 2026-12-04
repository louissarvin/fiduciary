import { createPublicClient, createWalletClient, defineChain, http } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { sepolia } from 'viem/chains';
import { env, HEDERA_CHAIN_ID } from '../../config/main-config.ts';

// viem's hederaTestnet lacks multicall3; it is deployed at the canonical address.
export const hederaTestnet = defineChain({
  id: HEDERA_CHAIN_ID,
  name: 'Hedera Testnet',
  nativeCurrency: { name: 'HBAR', symbol: 'HBAR', decimals: 18 },
  rpcUrls: { default: { http: [env.HEDERA_RPC_URL] } },
  contracts: { multicall3: { address: '0xcA11bde05977b3631167028862bE2a173976CA11' } },
});

export const hederaPublic = createPublicClient({ chain: hederaTestnet, transport: http(env.HEDERA_RPC_URL) });
export const sepoliaPublic = createPublicClient({ chain: sepolia, transport: http(env.SEPOLIA_RPC_URL) });

const hex = (k: string) => (k.startsWith('0x') ? k : `0x${k}`) as `0x${string}`;
export const auditorEvmAccount = privateKeyToAccount(hex(env.AUDITOR_PRIVATE_KEY));
export const trusteeEvmAccount = privateKeyToAccount(hex(env.TRUSTEE_PRIVATE_KEY));

// Do not lower the fee multiplier: the relay rejects maxFeePerGas below eth_gasPrice.
export const auditorHedera = createWalletClient({ account: auditorEvmAccount, chain: hederaTestnet, transport: http(env.HEDERA_RPC_URL) });
export const trusteeSepolia = createWalletClient({ account: trusteeEvmAccount, chain: sepolia, transport: http(env.SEPOLIA_RPC_URL) });
