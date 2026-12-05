// Read-only: address and balances of each bidder role. Sepolia: ETH and USDC. Hedera: account, HBAR, USDC association
// and balance from the mirror. Never prints keys.
// Usage: bun --env-file=.env scripts/e2e/bidder-status.ts [--chain sepolia|hedera] <ROLE> [ROLE...]
import { createPublicClient, erc20Abi, formatEther, formatUnits, http, type Hex } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { sepolia } from 'viem/chains';
import { CCA } from '../../src/modules/settlement/cca-params.ts';
import { hederaHolding, parseChain, type BidderRow } from './chain.ts';

const argv = process.argv.slice(2);
const ci = argv.indexOf('--chain');
const chain = parseChain(ci >= 0 ? argv[ci + 1] : undefined);
const roles = ci >= 0 ? argv.filter((_a, i) => i !== ci && i !== ci + 1) : argv;
if (!roles.length || !roles.every((r) => /^[A-Z][A-Z0-9_]*$/.test(r))) throw new Error('usage: bidder-status.ts [--chain sepolia|hedera] <ROLE> [ROLE...]');

const mirrorUrl = (process.env.MIRROR_URL || 'https://testnet.mirrornode.hedera.com').replace(/\/$/, '');
const mirrorGet = async <T>(path: string): Promise<T | null> => {
  const r = await fetch(mirrorUrl + path, { signal: AbortSignal.timeout(15_000) });
  if (r.status === 404) return null;
  if (!r.ok) throw new Error(`mirror ${path} HTTP ${r.status}`);
  return (await r.json()) as T;
};

let readSepolia: ((address: Hex) => Promise<Omit<BidderRow, 'role' | 'address'>>) | undefined;
if (chain === 'sepolia') {
  const rpc = process.env.SEPOLIA_RPC_URL;
  if (!rpc) throw new Error('SEPOLIA_RPC_URL must be set');
  const pub = createPublicClient({ chain: sepolia, transport: http(rpc, { retryCount: 2 }) });
  readSepolia = async (address) => {
    const [eth, usdc] = await Promise.all([pub.getBalance({ address }), pub.readContract({ address: CCA.usdc, abi: erc20Abi, functionName: 'balanceOf', args: [address] })]);
    return { eth: formatEther(eth), usdc: formatUnits(usdc, 6) };
  };
}

const rows: BidderRow[] = await Promise.all(
  roles.map(async (role) => {
    const key = process.env[`${role}_PRIVATE_KEY`];
    if (!key) return { role, error: `${role}_PRIVATE_KEY not set` };
    const address = privateKeyToAccount((key.startsWith('0x') ? key : `0x${key}`) as Hex).address;
    try {
      return { role, address, ...(readSepolia ? await readSepolia(address) : await hederaHolding(mirrorGet, address)) };
    } catch (e) {
      // viem's full message carries the RPC URL (which can hold an API key); shortMessage does not.
      const err = e as Error & { shortMessage?: string };
      return { role, address, error: (err.shortMessage ?? err.message).slice(0, 200) };
    }
  }),
);
console.log(JSON.stringify({ chain, bidders: rows }));
