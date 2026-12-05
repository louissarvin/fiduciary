// Place a USDC bid on a case's live Hedera CCA (HTS USDC 0.0.429274; placeBid approves the exact amount, HTS facades
// revert on maxUint256). Refuses unless the auction is on Hedera and its on-chain currency is USDC.
// Usage: bun --env-file=.env scripts/e2e/bid-hedera.ts <ROLE> <caseId> <amountUsdc> <maxUsdcPerShare> [--api <fiduciaryUrl>]
import { createWalletClient, erc20Abi, http, isAddress, parseAbi, parseUnits, type Address, type Hex } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { env } from '../../src/config/main-config.ts';
import { hederaPublic, hederaTestnet } from '../../src/lib/evm/clients.ts';
import { tickFor } from '../../src/modules/settlement/cca-chain.ts';
import { placeBid, type Pub, type Wallet } from '../../src/modules/settlement/cca.ts';
import { hashscan, mirrorTx } from '../cca-hedera-lib.ts';
import { auctionChainProblem, HEDERA_USDC, type AuctionChain } from './chain.ts';

const argv = process.argv.slice(2);
const ai = argv.indexOf('--api');
const api = new URL(ai >= 0 ? argv[ai + 1]! : env.PUBLIC_URL);
if (api.protocol !== 'http:' && api.protocol !== 'https:') throw new Error('--api must be an http(s) URL');
const [role, caseId, amountUsdc, maxPerShare] = ai >= 0 ? argv.filter((_a, i) => i !== ai && i !== ai + 1) : argv;
const AMOUNT = /^\d{1,9}(\.\d{1,6})?$/;
if (!role || !/^[A-Z][A-Z0-9_]*$/.test(role) || !caseId || !AMOUNT.test(amountUsdc ?? '') || !AMOUNT.test(maxPerShare ?? '')) {
  throw new Error('usage: bid-hedera.ts <ROLE> <caseId> <amountUsdc> <maxUsdcPerShare> [--api <fiduciaryUrl>]');
}
const key = process.env[`${role}_PRIVATE_KEY`];
if (!key) throw new Error(`${role}_PRIVATE_KEY must be set`);

type View = AuctionChain & { phase: string; auction: Address | null };
const res = await fetch(`${api.origin}/chapter/cases/${encodeURIComponent(caseId)}/auction`, { signal: AbortSignal.timeout(15_000) });
const v = ((await res.json()) as { data: View | null }).data;
if (v?.phase !== 'LIVE' || !v.auction || !isAddress(v.auction)) throw new Error(`auction not live: ${JSON.stringify(v)}`);
const problem = auctionChainProblem(v, 'hedera');
if (problem) throw new Error(problem);

const pub = hederaPublic as unknown as Pub;
const ccaCurrency = await pub.readContract({ address: v.auction, abi: parseAbi(['function currency() view returns (address)']), functionName: 'currency' });
if (ccaCurrency.toLowerCase() !== HEDERA_USDC.evm) throw new Error(`auction ${v.auction} currency is ${ccaCurrency} on chain, not USDC ${HEDERA_USDC.evm}`);
const decimals = await pub.readContract({ address: HEDERA_USDC.evm, abi: erc20Abi, functionName: 'decimals' });

const account = privateKeyToAccount((key.startsWith('0x') ? key : `0x${key}`) as Hex);
const wallet = createWalletClient({ account, chain: hederaTestnet, transport: http(env.HEDERA_RPC_URL) }) as unknown as Wallet;
const bid = await placeBid(pub, wallet, v.auction, parseUnits(amountUsdc!, decimals), parseUnits(maxPerShare!, decimals), { currency: HEDERA_USDC.evm, tick: tickFor(decimals) });
const m = await mirrorTx(bid.bidTx).catch(() => null);
console.log(
  JSON.stringify(
    { bidder: account.address, auction: v.auction, bidId: bid.bidId.toString(), bidTx: bid.bidTx, hederaTxId: m?.transactionId ?? null, hashscan: m ? hashscan(m.timestamp) : null, hashes: bid.hashes },
    null,
    1,
  ),
);
