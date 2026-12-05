// Place a Permit2 bid on a case's live CCA auction on Sepolia.
// Usage: bun --env-file=.env scripts/bid-auction.ts <ROLE> <caseId> <amountUsdc> <maxUsdcPerShare>
// ROLE names the env key <ROLE>_PRIVATE_KEY, e.g. HAIKU_DESK. Amounts are decimal USDC strings like "5" or "0.75".
import { createPublicClient, createWalletClient, http, parseUnits, type Address, type Hex } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { sepolia } from 'viem/chains';
import { env } from '../src/config/main-config.ts';
import { placeBid } from '../src/modules/settlement/cca.ts';

const [role, caseId, amountUsdc, maxPerShare] = process.argv.slice(2);
if (!role || !caseId || !amountUsdc || !maxPerShare) throw new Error('usage: bid-auction.ts <ROLE> <caseId> <amountUsdc> <maxUsdcPerShare>');
const key = process.env[`${role}_PRIVATE_KEY`];
if (!key) throw new Error(`${role}_PRIVATE_KEY must be set`);

const base = env.PUBLIC_URL.replace(/\/$/, '');
const r = (await (await fetch(`${base}/chapter/cases/${encodeURIComponent(caseId)}/auction`)).json()) as { data: { phase: string; auction: Address | null } | null };
if (r.data?.phase !== 'LIVE' || !r.data.auction) throw new Error(`auction not live: ${JSON.stringify(r.data)}`);

const transport = http(env.SEPOLIA_RPC_URL, { retryCount: 3 });
const pub = createPublicClient({ chain: sepolia, transport });
const bidder = createWalletClient({ account: privateKeyToAccount((key.startsWith('0x') ? key : `0x${key}`) as Hex), chain: sepolia, transport });
const bid = await placeBid(pub, bidder, r.data.auction, parseUnits(amountUsdc, 6), parseUnits(maxPerShare, 6));
console.log(JSON.stringify({ bidder: bidder.account.address, auction: r.data.auction, bidId: bid.bidId.toString(), bidTx: bid.bidTx, etherscan: `https://sepolia.etherscan.io/tx/${bid.bidTx}`, hashes: bid.hashes }, null, 1));
