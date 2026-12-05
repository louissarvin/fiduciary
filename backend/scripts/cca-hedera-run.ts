// End-to-end Uniswap CCA v2.1.0 auction on Hedera testnet against the factory/lens from cca-hedera-deploy.ts and the
// canonical Permit2. Currency is a self-issued 6-dp test token (no testnet USDC available to us); shares are SuccessorShares.
// Bidders: TRUSTEE and HAIKU_OWNER (HAIKU_DESK holds ~0.3 HBAR, too little for three bid-side txs).
// Usage: bun scripts/cca-hedera-run.ts   (after `forge build script/hedera/HederaTestUSD.sol` in contracts/)
import {
  createPublicClient,
  createWalletClient,
  encodeAbiParameters,
  encodePacked,
  concatHex,
  erc20Abi,
  http,
  maxUint256,
  parseAbi,
  parseAbiParameters,
  parseEventLogs,
  stringToHex,
  type Abi,
  type Address,
  type Hex,
  type Log
} from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { hederaTestnet } from 'viem/chains';
import { z } from 'zod';
import shares from '../src/modules/settlement/artifacts/SuccessorShares.json' with { type: 'json' };
import { HEDERA_RPC, hashscan, mirrorTx } from './cca-hedera-lib.ts';

const env = z
  .object({
    TRUSTEE_PRIVATE_KEY: z.string().regex(/^(0x)?[0-9a-fA-F]{64}$/),
    HAIKU_OWNER_PRIVATE_KEY: z.string().regex(/^(0x)?[0-9a-fA-F]{64}$/)
  })
  .parse(process.env);
const hex = (k: string) => (k.startsWith('0x') ? k : `0x${k}`) as Hex;

const FACTORY: Address = '0x000000001F26a0044BaA66024e7b6599c61963F8';
const LENS: Address = '0xc3C65F5453A3674aDb693cbdA3C842545cD30f53';
const PERMIT2: Address = '0x000000000022D473030F116dDEE9F6B43aC78BA3';
const ZERO: Address = '0x0000000000000000000000000000000000000000';

const Q96 = 2n ** 96n;
const TICK = Q96 / 10n ** 16n; // 0.0001 tUSD per whole share
const SUPPLY = 100n * 10n ** 18n;
const FLOOR_MICRO = 500_000n; // 0.50 tUSD per share
const START_DELAY = 25n; // Hedera blocks are ~2 s; leaves room for create, fund, arm and approvals
const DURATION = 40n;
const BIDS = [
  { who: 'owner', amount: 50_000_000n, maxMicro: 1_200_000n },
  { who: 'trustee', amount: 50_000_000n, maxMicro: 800_000n }
] as const;

const tusdArtifact = (await Bun.file(`${import.meta.dir}/../../contracts/out/HederaTestUSD.sol/HederaTestUSD.json`).json()) as {
  abi: Abi;
  bytecode: { object: Hex };
};

const auctionAbi = parseAbi([
  'struct Checkpoint { uint256 clearingPrice; uint256 currencyRaisedAtClearingPriceQ96X7; uint256 cumulativeMpsPerPrice; uint24 cumulativeMps; uint64 prev; uint64 next; }',
  'struct Bid { uint64 startBlock; uint24 startCumulativeMps; uint64 exitedBlock; uint256 maxPrice; address owner; uint256 amountQ96; uint256 tokensFilled; }',
  'struct Tick { uint256 next; uint256 currencyDemandQ96; }',
  'function onTokensReceived()',
  'function submitBid(uint256 maxPrice, uint128 amount, address owner, uint256 prevTickPrice, bytes hookData) payable returns (uint256)',
  'function checkpoint() returns (Checkpoint)',
  'function clearingPrice() view returns (uint256)',
  'function floorPrice() view returns (uint256)',
  'function ticks(uint256) view returns (Tick)',
  'function bids(uint256) view returns (Bid)',
  'function checkpoints(uint64) view returns (Checkpoint)',
  'function nextBidId() view returns (uint256)',
  'function currencyRaised() view returns (uint256)',
  'function isGraduated() view returns (bool)',
  'function exitBid(uint256 bidId)',
  'function exitPartiallyFilledBid(uint256 bidId, uint64 lastFullyFilledCheckpointBlock, uint64 outbidBlock)',
  'function claimTokensBatch(address owner, uint256[] bidIds)',
  'function sweepCurrency()',
  'function sweepUnsoldTokens()',
  'event BidSubmitted(uint256 indexed id, address indexed owner, uint256 price, uint128 amount)',
  'event BidExited(uint256 indexed bidId, address indexed owner, uint256 tokensFilled, uint256 currencyRefunded)',
  'event CurrencySwept(address indexed fundsRecipient, uint256 currencyAmount)',
  'event TokensSwept(address indexed tokensRecipient, uint256 tokensAmount)'
]);
const lensAbi = parseAbi([
  'struct Checkpoint { uint256 clearingPrice; uint256 currencyRaisedAtClearingPriceQ96X7; uint256 cumulativeMpsPerPrice; uint24 cumulativeMps; uint64 prev; uint64 next; }',
  'struct AuctionState { Checkpoint checkpoint; uint256 currencyRaised; uint256 totalCleared; bool isGraduated; }',
  'function state(address auction) returns (AuctionState)'
]);
const factoryAbi = parseAbi([
  'function create(address token, uint256 totalSupply, bytes configData, bytes32 salt) returns (address)',
  'function getAddress(address token, uint256 totalSupply, bytes configData, bytes32 salt, address sender) view returns (address)',
  'event AuctionCreated(address indexed auction, address indexed token, uint256 amount, bytes configData)'
]);
const permit2Abi = parseAbi(['function approve(address token, address spender, uint160 amount, uint48 expiration)']);

const pub = createPublicClient({ chain: hederaTestnet, transport: http(HEDERA_RPC, { retryCount: 3 }) });
const wallets = {
  trustee: createWalletClient({ account: privateKeyToAccount(hex(env.TRUSTEE_PRIVATE_KEY)), chain: hederaTestnet, transport: http(HEDERA_RPC) }),
  owner: createWalletClient({ account: privateKeyToAccount(hex(env.HAIKU_OWNER_PRIVATE_KEY)), chain: hederaTestnet, transport: http(HEDERA_RPC) })
};
type Who = keyof typeof wallets;

const txs: { label: string; from: Who; hash: Hex; gasUsed: string; hbar: number; block: string }[] = [];

async function record(label: string, from: Who, hash: Hex) {
  const rc = await pub.waitForTransactionReceipt({ hash, timeout: 180_000 });
  if (rc.status !== 'success') throw new Error(`${label} reverted in ${hash}`);
  const hbar = Number(rc.gasUsed * rc.effectiveGasPrice) / 1e18;
  txs.push({ label, from, hash, gasUsed: rc.gasUsed.toString(), hbar, block: rc.blockNumber.toString() });
  console.log(`  ${label}: ${hash} gas ${rc.gasUsed} (${hbar.toFixed(4)} HBAR) block ${rc.blockNumber}`);
  return rc;
}

/** Simulate first so a revert surfaces with its decoded reason instead of a paid failed tx; 30% gas padding. */
async function send(label: string, from: Who, to: Address, abi: Abi, functionName: string, args: readonly unknown[] = []) {
  const w = wallets[from];
  const { request } = await pub.simulateContract({ account: w.account, address: to, abi, functionName, args } as never);
  const gas = ((await pub.estimateContractGas({ account: w.account, address: to, abi, functionName, args } as never)) * 13n) / 10n;
  const hash = await w.writeContract({ ...(request as object), gas } as never);
  return record(label, from, hash);
}

async function deploy(label: string, from: Who, abi: Abi, bytecode: Hex, args: readonly unknown[]) {
  const hash = await wallets[from].deployContract({ abi, bytecode, args } as never);
  const rc = await record(label, from, hash);
  if (!rc.contractAddress) throw new Error(`${label}: no contract address`);
  return rc.contractAddress;
}

async function waitBlock(target: bigint) {
  for (;;) {
    const head = await pub.getBlockNumber();
    if (head >= target) return head;
    console.log(`  head ${head}, waiting for ${target}`);
    await Bun.sleep(Math.min(Number(target - head) * 2_000, 20_000));
  }
}

const toQ96 = (microPerShare: bigint) => {
  const q = (microPerShare * Q96) / 10n ** 18n;
  return q - (q % TICK);
};
const q96ToMicro = (q: bigint) => (q * 10n ** 18n + Q96 - 1n) / Q96;
const fmt = (micro: bigint) => `${micro / 1_000_000n}.${(micro % 1_000_000n).toString().padStart(6, '0')}`;

const addr = { trustee: wallets.trustee.account.address, owner: wallets.owner.account.address };
const hbarBefore = { trustee: await pub.getBalance({ address: addr.trustee }), owner: await pub.getBalance({ address: addr.owner }) };
console.log(`chain ${await pub.getChainId()} trustee ${addr.trustee} owner ${addr.owner}`);
for (const [k, v] of [['factory', FACTORY], ['lens', LENS], ['permit2', PERMIT2]] as const) {
  const code = await pub.getCode({ address: v });
  if (!code || code === '0x') throw new Error(`${k} ${v} has no code on Hedera testnet; run cca-hedera-deploy.ts`);
}

console.log('setup');
const tusd = await deploy('deploy tUSD', 'trustee', tusdArtifact.abi, tusdArtifact.bytecode.object, [addr.trustee, 1_000_000n * 10n ** 6n]);
await send('tUSD to owner', 'trustee', tusd, erc20Abi, 'transfer', [addr.owner, 60_000_000n]);
const caseId = `hedera${Date.now().toString(36)}`;
const caseHex = stringToHex(caseId, { size: 32 });
const sharesAddr = await deploy('deploy SuccessorShares', 'trustee', shares.abi as Abi, shares.bytecode as Hex, [
  'Hedera CCA Smoke Shares',
  'SUCC',
  caseHex,
  addr.trustee,
  SUPPLY
]);

const head = await pub.getBlockNumber();
const startBlock = head + START_DELAY;
const endBlock = startBlock + DURATION;
const floorPrice = toQ96(FLOOR_MICRO);
const requiredCurrencyRaised = (SUPPLY * floorPrice) / Q96;
const mps = 10_000_000n / DURATION;
const steps = concatHex([
  encodePacked(['uint24', 'uint40'], [Number(mps), Number(DURATION - 1n)]),
  encodePacked(['uint24', 'uint40'], [Number(10_000_000n - mps * (DURATION - 1n)), 1])
]);
const configData = encodeAbiParameters(
  parseAbiParameters(
    '(address currency, address tokensRecipient, address fundsRecipient, uint64 startBlock, uint64 endBlock, uint64 claimBlock, uint256 tickSpacing, address validationHook, uint256 floorPrice, uint128 requiredCurrencyRaised, bytes auctionStepsData)'
  ),
  [
    {
      currency: tusd,
      tokensRecipient: addr.trustee,
      fundsRecipient: addr.trustee,
      startBlock,
      endBlock,
      claimBlock: endBlock,
      tickSpacing: TICK,
      validationHook: ZERO,
      floorPrice,
      requiredCurrencyRaised,
      auctionStepsData: steps
    }
  ]
);
const auction = await pub.readContract({ address: FACTORY, abi: factoryAbi, functionName: 'getAddress', args: [sharesAddr, SUPPLY, configData, caseHex, addr.trustee] });
const createRc = await send('factory.create', 'trustee', FACTORY, factoryAbi, 'create', [sharesAddr, SUPPLY, configData, caseHex]);
const [created] = parseEventLogs({ abi: factoryAbi, eventName: 'AuctionCreated', logs: createRc.logs as Log[] });
if (created?.args.auction.toLowerCase() !== auction.toLowerCase()) throw new Error(`auction ${created?.args.auction} != predicted ${auction}`);
await send('fund auction', 'trustee', sharesAddr, erc20Abi, 'transfer', [auction, SUPPLY]);
await send('onTokensReceived', 'trustee', auction, auctionAbi, 'onTokensReceived');
console.log({ auction, startBlock, endBlock, floorPrice, requiredCurrencyRaised: fmt(requiredCurrencyRaised) });

console.log('bidder approvals');
const exp = Number((await pub.getBlock()).timestamp) + 3600;
for (const b of BIDS) {
  await send(`${b.who} tUSD.approve(Permit2)`, b.who, tusd, erc20Abi, 'approve', [PERMIT2, maxUint256]);
  await send(`${b.who} Permit2.approve(auction)`, b.who, PERMIT2, permit2Abi, 'approve', [tusd, auction, b.amount, exp]);
}

console.log('bids');
await waitBlock(startBlock + 1n);
const bidIds: Record<string, string> = {};
for (const b of BIDS) {
  const maxPrice = toQ96(b.maxMicro);
  // prevTickPrice: initialized tick just below maxPrice, walking up from the floor
  let prev = floorPrice;
  for (;;) {
    const { next } = await pub.readContract({ address: auction, abi: auctionAbi, functionName: 'ticks', args: [prev] });
    if (next >= maxPrice) break;
    prev = next;
  }
  const rc = await send(`${b.who} submitBid`, b.who, auction, auctionAbi, 'submitBid', [maxPrice, b.amount, addr[b.who], prev, '0x']);
  const [ev] = parseEventLogs({ abi: auctionAbi, eventName: 'BidSubmitted', logs: rc.logs as Log[] });
  bidIds[b.who] = ev!.args.id.toString();
}
const { result: live } = await pub.simulateContract({ address: LENS, abi: lensAbi, functionName: 'state', args: [auction] });
console.log('lens', { clearing: fmt(q96ToMicro(live.checkpoint.clearingPrice)), raised: fmt(live.currencyRaised), graduated: live.isGraduated });

console.log('settle');
await waitBlock(endBlock);
await send('final checkpoint', 'trustee', auction, auctionAbi, 'checkpoint');
const [finalPrice, graduated, raised, nBids] = await Promise.all([
  pub.readContract({ address: auction, abi: auctionAbi, functionName: 'clearingPrice' }),
  pub.readContract({ address: auction, abi: auctionAbi, functionName: 'isGraduated' }),
  pub.readContract({ address: auction, abi: auctionAbi, functionName: 'currencyRaised' }),
  pub.readContract({ address: auction, abi: auctionAbi, functionName: 'nextBidId' })
]);
console.log({ finalPrice: fmt(q96ToMicro(finalPrice)), graduated, raised: fmt(raised) });

let proceeds = 0n;
if (graduated) {
  const rc = await send('sweepCurrency', 'trustee', auction, auctionAbi, 'sweepCurrency');
  proceeds = parseEventLogs({ abi: auctionAbi, eventName: 'CurrencySwept', logs: rc.logs as Log[] })[0]!.args.currencyAmount;
}
let unsoldSwept = 0n;
try {
  const rc = await send('sweepUnsoldTokens', 'trustee', auction, auctionAbi, 'sweepUnsoldTokens');
  unsoldSwept = parseEventLogs({ abi: auctionAbi, eventName: 'TokensSwept', logs: rc.logs as Log[] })[0]?.args.tokensAmount ?? 0n;
} catch (e) {
  console.log(`  sweepUnsoldTokens skipped: ${(e as Error).message.split('\n')[0]}`);
}

const fills: { id: string; owner: Address; tokensFilled: string; refunded: string }[] = [];
for (let id = 0n; id < nBids; id++) {
  const b = await pub.readContract({ address: auction, abi: auctionAbi, functionName: 'bids', args: [id] });
  let rc;
  if (!graduated || b.maxPrice > finalPrice) rc = await send(`exitBid ${id}`, 'trustee', auction, auctionAbi, 'exitBid', [id]);
  else {
    // Hints: last checkpoint strictly below maxPrice, first strictly above (0 if none)
    let blk = b.startBlock;
    let lastFull = 0n;
    let outbid = 0n;
    for (;;) {
      const cp = await pub.readContract({ address: auction, abi: auctionAbi, functionName: 'checkpoints', args: [blk] });
      if (cp.clearingPrice < b.maxPrice) lastFull = blk;
      else if (cp.clearingPrice > b.maxPrice) {
        outbid = blk;
        break;
      }
      if (cp.next === 2n ** 64n - 1n) break;
      blk = cp.next;
    }
    rc = await send(`exitPartiallyFilledBid ${id}`, 'trustee', auction, auctionAbi, 'exitPartiallyFilledBid', [id, lastFull, outbid]);
  }
  const [ev] = parseEventLogs({ abi: auctionAbi, eventName: 'BidExited', logs: rc.logs as Log[] });
  fills.push({ id: id.toString(), owner: ev!.args.owner, tokensFilled: ev!.args.tokensFilled.toString(), refunded: ev!.args.currencyRefunded.toString() });
}
if (graduated) {
  for (const who of Object.keys(addr) as Who[]) {
    const ids = fills.filter((f) => f.owner.toLowerCase() === addr[who].toLowerCase() && BigInt(f.tokensFilled) > 0n).map((f) => BigInt(f.id));
    if (ids.length) await send(`claimTokensBatch ${who}`, 'trustee', auction, auctionAbi, 'claimTokensBatch', [addr[who], ids]);
  }
}

const sharesOf = async (a: Address) => (await pub.readContract({ address: sharesAddr, abi: erc20Abi, functionName: 'balanceOf', args: [a] })).toString();
const hbarAfter = { trustee: await pub.getBalance({ address: addr.trustee }), owner: await pub.getBalance({ address: addr.owner }) };

console.log('mirror lookups');
const txOut = [];
for (const t of txs) {
  const m = await mirrorTx(t.hash);
  txOut.push({ ...t, hederaTxId: m.transactionId, consensusTimestamp: m.timestamp, hashscan: hashscan(m.timestamp) });
}

const out = {
  network: 'hedera-testnet',
  chainId: 296,
  ranAt: new Date().toISOString(),
  caseId,
  disclosure:
    'Currency is tUSD, a self-issued 6-dp ERC-20 test token deployed for this run (no testnet USDC available). Bidders are TRUSTEE (also the seller) and HAIKU_OWNER.',
  contracts: {
    factory: FACTORY,
    lens: LENS,
    permit2: PERMIT2,
    tUSD: tusd,
    shares: sharesAddr,
    auction,
    hashscan: Object.fromEntries(
      Object.entries({ factory: FACTORY, lens: LENS, permit2: PERMIT2, tUSD: tusd, shares: sharesAddr, auction }).map(([k, v]) => [k, `https://hashscan.io/testnet/contract/${v}`])
    )
  },
  params: {
    supply: SUPPLY.toString(),
    floorMicroPerShare: FLOOR_MICRO.toString(),
    floorQ96: floorPrice.toString(),
    requiredCurrencyRaised: requiredCurrencyRaised.toString(),
    startBlock: startBlock.toString(),
    endBlock: endBlock.toString(),
    bids: BIDS.map((b) => ({ ...b, amount: b.amount.toString(), maxMicro: b.maxMicro.toString(), bidId: bidIds[b.who] }))
  },
  result: {
    finalPriceMicroPerShare: q96ToMicro(finalPrice).toString(),
    graduated,
    currencyRaised: raised.toString(),
    proceedsSwept: proceeds.toString(),
    unsoldTokensSwept: unsoldSwept.toString(),
    fills,
    sharesTrustee: await sharesOf(addr.trustee),
    sharesOwner: await sharesOf(addr.owner),
    hbarSpent: {
      trustee: Number(hbarBefore.trustee - hbarAfter.trustee) / 1e18,
      owner: Number(hbarBefore.owner - hbarAfter.owner) / 1e18
    }
  },
  txs: txOut
};
console.log(JSON.stringify(out.result, null, 2));
await Bun.write(`${import.meta.dir}/out/cca-hedera-run.json`, `${JSON.stringify(out, null, 2)}\n`);
