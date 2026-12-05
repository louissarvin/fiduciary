// End-to-end CCA run with the backend's TypeScript flow: deploy shares, create + fund the auction,
// one Permit2 bid from HAIKU_DESK, wait for the end, settle, print every hash and the winner.
// Usage: bun scripts/cca-sepolia-run.ts [fork RPC URL]   (no argument = real Sepolia, writes scripts/out/sepolia-cca-run.json)
import { createPublicClient, createWalletClient, erc20Abi, http, type Hex } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { sepolia } from 'viem/chains';
import { z } from 'zod';
import { createAuction, placeBid, readAuction, settleAuction, type CreateProgress, type SettleProgress } from '../src/modules/settlement/cca.ts';
import { CCA, caseIdToBytes32, fmtUsdc, q96ToMicroUsdc } from '../src/modules/settlement/cca-params.ts';

const env = z
  .object({
    SEPOLIA_RPC_URL: z.url(),
    TRUSTEE_PRIVATE_KEY: z.string().regex(/^(0x)?[0-9a-fA-F]{64}$/),
    HAIKU_DESK_PRIVATE_KEY: z.string().regex(/^(0x)?[0-9a-fA-F]{64}$/)
  })
  .parse(process.env);
const hex = (k: string) => (k.startsWith('0x') ? k : `0x${k}`) as Hex;

const forkUrl = process.argv[2];
const rpc = forkUrl ?? env.SEPOLIA_RPC_URL;
const DURATION = 50n;
const FLOOR_MICRO = 500_000n; // 0.50 USDC per share
const SUPPLY = 100n * 10n ** 18n;
const BID_MICRO = 5_000_000n; // 5 USDC
const BID_MAX_MICRO = 600_000n; // 0.60 per share

// anvil mines forked blocks slowly; a retried anvil_mine would mine twice.
const pub = createPublicClient({ chain: sepolia, transport: http(rpc, forkUrl ? { timeout: 300_000, retryCount: 0 } : { retryCount: 3 }) });
const trustee = createWalletClient({ account: privateKeyToAccount(hex(env.TRUSTEE_PRIVATE_KEY)), chain: sepolia, transport: http(rpc) });
const desk = createWalletClient({ account: privateKeyToAccount(hex(env.HAIKU_DESK_PRIVATE_KEY)), chain: sepolia, transport: http(rpc) });

const mine = async (blocks: bigint) => {
  if (forkUrl) await pub.request({ method: 'anvil_mine' as 'eth_blockNumber', params: [`0x${blocks.toString(16)}`] as never });
};
const waitFor = async (block: bigint) => {
  for (;;) {
    const head = await pub.getBlockNumber();
    if (head >= block) return;
    if (forkUrl) await mine(block - head > 10n ? 10n : block - head);
    else {
      console.log(`  head ${head}, waiting for ${block} (${block - head} blocks)`);
      await Bun.sleep(Math.min(Number(block - head) * 12_000, 60_000));
    }
  }
};

const caseId = `smoke${Date.now().toString(36)}`;
const usdcBefore = await pub.readContract({ address: CCA.usdc, abi: erc20Abi, functionName: 'balanceOf', args: [trustee.account.address] });
const ethBefore = await pub.getBalance({ address: trustee.account.address });
console.log(`mode ${forkUrl ? 'FORK' : 'SEPOLIA'} chain ${await pub.getChainId()} case ${caseId}`);
console.log(`trustee ${trustee.account.address} ETH ${ethBefore} USDC ${fmtUsdc(usdcBefore)}; bidder ${desk.account.address}`);

let progress: CreateProgress = { supply: SUPPLY.toString(), durationBlocks: DURATION.toString(), floorMicroPerShare: FLOOR_MICRO.toString() };
const created = await createAuction(pub, trustee, {
  name: 'Haiku Desk Successor Shares',
  caseIdHex: caseIdToBytes32(caseId),
  progress,
  save: async (p) => {
    progress = p;
  }
});
console.log('created', { shares: created.shares, auction: created.auction, startBlock: created.startBlock, endBlock: created.endBlock });
console.log('  txs', { deploy: created.sharesTx, create: created.createTx, fund: created.fundTx, arm: created.armTx });

await waitFor(BigInt(created.startBlock) + 2n);
const bid = await placeBid(pub, desk, created.auction, BID_MICRO, BID_MAX_MICRO);
console.log('bid', { bidId: bid.bidId, maxPriceQ96: bid.maxPriceQ96, hashes: bid.hashes });
await mine(2n);
const live = await readAuction(pub, created.auction);
console.log('lens', { price: fmtUsdc(q96ToMicroUsdc(live.clearingPriceQ96, 'ceil')), raised: fmtUsdc(live.currencyRaised), bids: live.bids });

await waitFor(BigInt(created.endBlock));
let settle: SettleProgress = {};
const settled = await settleAuction(pub, trustee, {
  auction: created.auction,
  progress: settle,
  save: async (p) => {
    settle = p;
  }
});
const usdcAfter = await pub.readContract({ address: CCA.usdc, abi: erc20Abi, functionName: 'balanceOf', args: [trustee.account.address] });
const winnerShares = settled.winner
  ? await pub.readContract({ address: created.shares, abi: erc20Abi, functionName: 'balanceOf', args: [settled.winner] })
  : 0n;
const ethAfter = await pub.getBalance({ address: trustee.account.address });

const out = {
  mode: forkUrl ? 'fork' : 'sepolia',
  caseId,
  ranAt: new Date().toISOString(),
  trustee: trustee.account.address,
  bidder: desk.account.address,
  shares: created.shares,
  auction: created.auction,
  startBlock: created.startBlock,
  endBlock: created.endBlock,
  floorQ96: created.floorQ96,
  txs: {
    deployShares: created.sharesTx,
    create: created.createTx,
    fund: created.fundTx,
    arm: created.armTx,
    bid: bid.hashes,
    finalCheckpoint: settled.finalCheckpointTx,
    exits: settled.exits,
    claims: settled.claims,
    sweepCurrency: settled.sweepCurrencyTx,
    sweepUnsoldTokens: settled.sweepTokensTx
  },
  finalPriceMicroUsdc: q96ToMicroUsdc(BigInt(settled.finalPriceQ96!), 'ceil').toString(),
  proceedsMicroUsdc: settled.proceedsMicro,
  trusteeUsdcDelta: (usdcAfter - usdcBefore).toString(),
  winner: settled.winner,
  winnerShares: winnerShares.toString(),
  fills: settled.fills,
  trusteeGasWei: (ethBefore - ethAfter).toString()
};
console.log(JSON.stringify(out, null, 2));
await Bun.write(`${import.meta.dir}/out/sepolia-cca-${forkUrl ? 'fork' : 'run'}.json`, `${JSON.stringify(out, null, 2)}\n`);
