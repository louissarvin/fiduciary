import {
  toFunctionSelector,
  BaseError,
  ContractFunctionRevertedError,
  encodeFunctionData,
  erc20Abi,
  maxUint256,
  parseAbi,
  parseEventLogs,
  type Log,
  type Abi,
  type Account,
  type Address,
  type Chain,
  type Hex,
  type PublicClient,
  type Transport,
  type WalletClient
} from 'viem';
import { env } from '../../config/main-config.ts';
import shares from './artifacts/SuccessorShares.json' with { type: 'json' };
import {
  CCA,
  TICK,
  buildAuctionParams,
  encodeAuctionConfig,
  exitHints,
  hookConfig,
  atomicToQ96,
  pickWinner,
  startBlockStale,
  ZERO,
  deferralRisk,
  type BidFill,
  type HookSrc,
  type Market
} from './cca-params.ts';
import { fromUsdMicro, isLongZero } from './cca-chain.ts';

// Uniswap CCA v2.1.0 on Sepolia (and Hedera testnet, same addresses), mirroring contracts/script/*.s.sol in viem (research/11 section 3, research/25 section 3).

export type Pub = PublicClient<Transport, Chain>;
export type Wallet = WalletClient<Transport, Chain, Account>;

const checkpointTuple =
  'struct Checkpoint { uint256 clearingPrice; uint256 currencyRaisedAtClearingPriceQ96X7; uint256 cumulativeMpsPerPrice; uint24 cumulativeMps; uint64 prev; uint64 next; }';
export const auctionAbi = parseAbi([
  checkpointTuple,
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
  'function endBlock() view returns (uint64)',
  'function claimBlock() view returns (uint64)',
  'function currencyRaised() view returns (uint256)',
  'function isGraduated() view returns (bool)',
  'function exitBid(uint256 bidId)',
  'function exitPartiallyFilledBid(uint256 bidId, uint64 lastFullyFilledCheckpointBlock, uint64 outbidBlock)',
  'function claimTokens(uint256 bidId)',
  'function claimTokensBatch(address owner, uint256[] bidIds)',
  'function totalSupply() view returns (uint128)',
  'function sweepCurrency()',
  'function sweepUnsoldTokens()',
  'function sweepCurrencyBlock() view returns (uint256)',
  'function sweepUnsoldTokensBlock() view returns (uint256)',
  'function validationHook() view returns (address)',
  'event BidSubmitted(uint256 indexed id, address indexed owner, uint256 price, uint128 amount)',
  'event BidExited(uint256 indexed bidId, address indexed owner, uint256 tokensFilled, uint256 currencyRefunded)',
  'event CurrencySwept(address indexed fundsRecipient, uint256 currencyAmount)',
  'error BidMustBeAboveClearingPrice()',
  'error TokensNotReceived()',
  'error AuctionNotStarted()',
  'error AuctionIsOver()',
  'error CannotExitBid()',
  'error InvalidLastFullyFilledCheckpointHint()',
  'error BidNotExited()',
  'error BidAlreadyExited()',
  'error NotGraduated()',
  'error NotClaimable()',
  'error AuctionIsNotOver()',
  'error CannotSweepCurrency()',
  'error CannotSweepTokens()',
  'error BatchClaimDifferentOwner(address expectedOwner, address receivedOwner)',
  'error InvalidOutbidBlockCheckpointHint()',
  'error NotAuthorized(address authorized, address caller)',
  'error ValidationHookCallFailed(bytes reason)'
]);
// contracts/src/MinBidHook.sol
export const minBidHookAbi = parseAbi([
  'function minBidAmount() view returns (uint128)',
  'function requireEoaOwner() view returns (bool)',
  'function supportsInterface(bytes4 interfaceId) view returns (bool)',
  'error BidBelowMinimum(uint128 amount, uint128 minimum)',
  'error OwnerNotEOA(address owner)'
]);
export const lensAbi = parseAbi([
  checkpointTuple,
  'struct AuctionState { Checkpoint checkpoint; uint256 currencyRaised; uint256 totalCleared; bool isGraduated; }',
  'function state(address auction) returns (AuctionState)',
  'error CheckpointFailed()'
]);
const factoryAbi = parseAbi([
  'function create(address token, uint256 totalSupply, bytes configData, bytes32 salt) returns (address)',
  'function getAddress(address token, uint256 totalSupply, bytes configData, bytes32 salt, address sender) view returns (address)'
]);
const permit2Abi = parseAbi(['function approve(address token, address spender, uint160 amount, uint48 expiration)']);
const ALL_ERRORS = [...auctionAbi, ...lensAbi, ...erc20Abi, ...minBidHookAbi] as Abi;

// One signer, no mempool reordering: serialize every write so nonces never collide across cases.
let queue: Promise<unknown> = Promise.resolve();
const serial = <T>(fn: () => Promise<T>): Promise<T> => {
  const run = queue.then(fn, fn);
  queue = run.catch(() => undefined);
  return run;
};

// A trailing node can also report a stale pending nonce; never go below what we already broadcast.
// Keyed per chain: the trustee key has the same address on Sepolia and Hedera.
const nextNonce = new Map<string, number>();
const nonceKey = (pub: Pub, address: Address) => `${pub.chain?.id ?? 0}:${address.toLowerCase()}`;
async function takeNonce(pub: Pub, address: Address) {
  const remote = await pub.getTransactionCount({ address, blockTag: 'pending' });
  return Math.max(remote, nextNonce.get(nonceKey(pub, address)) ?? 0);
}
const usedNonce = (pub: Pub, address: Address, n: number) => nextNonce.set(nonceKey(pub, address), n + 1);

export interface Sent {
  hash: Hex;
  gasUsed: bigint;
  block: bigint;
  logs: Log[];
}

/** Revert name (or first message line) for logs and lastError. */
export function revertReason(e: unknown): string {
  if (e instanceof BaseError) {
    const r = e.walk((x) => x instanceof ContractFunctionRevertedError);
    if (r instanceof ContractFunctionRevertedError) return r.data?.errorName ?? r.reason ?? r.shortMessage;
    return e.shortMessage;
  }
  return (e as Error).message.split('\n')[0] ?? 'unknown';
}

// Public RPCs load-balance across nodes that can trail by a block: a call right after our own receipt may
// not see it yet. Retry reverting pre-checks and pin follow-up reads to the receipt block.
const LAG_RETRIES = 4;
const LAG_DELAY_MS = 4_000;

export async function retryLag<T>(fn: () => Promise<T>): Promise<T> {
  for (let i = 0; ; i++) {
    try {
      return await fn();
    } catch (e) {
      if (i >= LAG_RETRIES - 1) throw e;
      await Bun.sleep(LAG_DELAY_MS);
    }
  }
}

/** Pre-send simulation revert; `errorName` is the decoded custom error (or the first message line). */
export class TxRevert extends Error {
  constructor(
    readonly functionName: string,
    readonly errorName: string
  ) {
    super(`${functionName} would revert: ${errorName}`);
  }
}

/** Simulate, estimate with 30% padding (an unpadded post-end checkpoint ran out of gas on the fork), send, require success. */
export function send(pub: Pub, wallet: Wallet, call: { to: Address; abi: Abi; functionName: string; args?: readonly unknown[] }): Promise<Sent> {
  return serial(async () => {
    const data = encodeFunctionData({ abi: call.abi, functionName: call.functionName, args: call.args ?? [] });
    let gas: bigint;
    try {
      gas = await retryLag(async () => {
        await pub.call({ account: wallet.account, to: call.to, data });
        return ((await pub.estimateGas({ account: wallet.account, to: call.to, data })) * 13n) / 10n;
      });
    } catch (e) {
      // Re-run as simulateContract only to decode the custom error with the full ABI set.
      const err = await pub
        .simulateContract({ account: wallet.account, address: call.to, abi: [...call.abi, ...ALL_ERRORS] as Abi, functionName: call.functionName, args: call.args ?? [] })
        .then(() => e)
        .catch((x: unknown) => x);
      throw new TxRevert(call.functionName, revertReason(err));
    }
    const nonce = await takeNonce(pub, wallet.account.address);
    const hash = await wallet.sendTransaction({ to: call.to, data, gas, nonce, chain: wallet.chain, account: wallet.account });
    usedNonce(pub, wallet.account.address, nonce);
    const rc = await pub.waitForTransactionReceipt({ hash, timeout: 180_000 });
    if (rc.status !== 'success') throw new Error(`${call.functionName} reverted in ${hash}`);
    return { hash, gasUsed: rc.gasUsed, block: rc.blockNumber, logs: rc.logs };
  });
}

export interface CreateProgress {
  supply: string; // 18 dp units
  durationBlocks: string;
  floorMicroPerShare: string;
  shares?: Address;
  sharesTx?: Hex;
  configData?: Hex;
  startBlock?: string;
  endBlock?: string;
  floorQ96?: string;
  requiredRaisedMicro?: string;
  validationHook?: Address;
  /** Set only for a non-canonical factory (Hedera HTS USDC); absent means CCA.factory. */
  factory?: Address;
  auction?: Address;
  createTx?: Hex;
  fundTx?: Hex;
  armTx?: Hex;
  gasUsed?: string;
}

/** Non-Sepolia market for createAuction; the hook is explicit because CCA_VALIDATION_HOOK names a Sepolia contract. */
export type ChainMarket = Market & { startSafetyBlocks: bigint; validationHook: Address; minBidMicro: bigint; decimals: number };

type CreateArgs = {
  name: string;
  caseIdHex: Hex;
  progress: CreateProgress;
  save: (p: CreateProgress) => Promise<void>;
  market?: ChainMarket;
  /** Sepolia hook keys for checkHook; absent means the validated env. */
  hookSrc?: HookSrc;
};
type Created = Required<Pick<CreateProgress, 'shares' | 'auction' | 'startBlock' | 'endBlock' | 'floorQ96'>> & CreateProgress;

/** Shared state of one createAuction call; `gas` accumulates across steps and is persisted with `p`. */
interface CreateCtx {
  pub: Pub;
  wallet: Wallet;
  trustee: Address;
  supply: bigint;
  p: CreateProgress;
  gas: bigint;
  persist: () => Promise<void>;
}

/**
 * Deploy SuccessorShares, create the auction, transfer the supply, call onTokensReceived.
 * Resumable: `save` persists each step so a crash never redeploys or double-funds.
 * Without `market` this is the Sepolia USDC auction exactly as before.
 */
export async function createAuction(pub: Pub, wallet: Wallet, x: CreateArgs): Promise<Created> {
  const p = { ...x.progress };
  const c: CreateCtx = {
    pub,
    wallet,
    trustee: wallet.account.address,
    supply: BigInt(p.supply),
    p,
    gas: BigInt(p.gasUsed ?? '0'),
    persist: async () => {
      p.gasUsed = c.gas.toString();
      await x.save({ ...p });
    }
  };
  if (!p.shares) await deployShares(c, x);
  if (!p.auction || !p.createTx) await createOnFactory(c, x);
  if (!p.fundTx) await fundAuction(c);
  if (!p.armTx) await armAuction(c);
  return p as Created;
}

const hasCode = async (pub: Pub, address: Address) => {
  const code = await retryLag(() => pub.getCode({ address }));
  return !!code && code !== '0x';
};

async function deployShares(c: CreateCtx, x: CreateArgs) {
  const { pub, wallet, trustee, p } = c;
  const hash = await serial(async () => {
    const nonce = await takeNonce(pub, trustee);
    const h = await wallet.deployContract({
      abi: shares.abi as Abi,
      bytecode: shares.bytecode as Hex,
      args: [x.name, 'SUCC', x.caseIdHex, trustee, c.supply],
      nonce,
      chain: wallet.chain,
      account: wallet.account
    });
    usedNonce(pub, trustee, nonce);
    return h;
  });
  const rc = await pub.waitForTransactionReceipt({ hash, timeout: 180_000 });
  if (rc.status !== 'success' || !rc.contractAddress) throw new Error(`SuccessorShares deploy failed ${hash}`);
  p.shares = rc.contractAddress;
  p.sharesTx = hash;
  c.gas += rc.gasUsed;
  await c.persist();
}

/** True when the saved config must be (re)built before create. */
async function needsParams(c: CreateCtx, head: bigint, market?: ChainMarket) {
  const { p } = c;
  if (!p.configData || !p.auction) return true;
  // Rebuild an undeployed resume whose startBlock is near or past (it would open late or already over)
  // or whose config predates the required raise (built with zero).
  if (!p.requiredRaisedMicro || (p.startBlock && startBlockStale(head, BigInt(p.startBlock), market?.startSafetyBlocks))) {
    return !(await hasCode(c.pub, p.auction));
  }
  return false;
}

/** Verifies the hook, encodes the config and derives the auction address. */
async function resolveParams(c: CreateCtx, x: CreateArgs, head: bigint) {
  const { pub, p } = c;
  const validationHook = x.market
    ? await verifyHook(pub, x.market.validationHook, fromUsdMicro(x.market.minBidMicro, x.market), 'CCA_HEDERA_VALIDATION_HOOK')
    : await checkHook(pub, x.hookSrc);
  const params = buildAuctionParams({
    trustee: c.trustee,
    supply: c.supply,
    floorMicroPerShare: BigInt(p.floorMicroPerShare),
    duration: BigInt(p.durationBlocks),
    head,
    validationHook,
    market: x.market
  });
  p.configData = encodeAuctionConfig(params);
  p.startBlock = params.startBlock.toString();
  p.endBlock = params.endBlock.toString();
  p.floorQ96 = params.floorPrice.toString();
  p.requiredRaisedMicro = params.requiredCurrencyRaised.toString();
  p.validationHook = params.validationHook;
  if (x.market?.factory) p.factory = x.market.factory;
  // Factory salt is keccak(sender, salt), so the address is known before create.
  p.auction = await pub.readContract({
    address: p.factory ?? CCA.factory,
    abi: factoryAbi,
    functionName: 'getAddress',
    args: [p.shares!, c.supply, p.configData, x.caseIdHex, c.trustee]
  });
  await c.persist();
}

async function createOnFactory(c: CreateCtx, x: CreateArgs) {
  const { pub, p } = c;
  const head = await pub.getBlockNumber();
  if (await needsParams(c, head, x.market)) await resolveParams(c, x, head);
  if (!p.auction || !p.configData) throw new Error('auction address not derived');
  if (!(await hasCode(pub, p.auction))) {
    const s = await send(pub, c.wallet, { to: p.factory ?? CCA.factory, abi: factoryAbi, functionName: 'create', args: [p.shares!, c.supply, p.configData, x.caseIdHex] });
    p.createTx = s.hash;
    c.gas += s.gasUsed;
  } else {
    p.createTx = p.createTx ?? '0x';
  }
  await c.persist();
}

async function fundAuction(c: CreateCtx) {
  const { pub, p, supply } = c;
  const [token, auction] = [p.shares!, p.auction!];
  const bal = await pub.readContract({ address: token, abi: erc20Abi, functionName: 'balanceOf', args: [auction] });
  if (bal < supply) {
    const s = await send(pub, c.wallet, { to: token, abi: erc20Abi, functionName: 'transfer', args: [auction, supply - bal] });
    p.fundTx = s.hash;
    c.gas += s.gasUsed;
  } else {
    p.fundTx = '0x';
  }
  await c.persist();
}

async function armAuction(c: CreateCtx) {
  const s = await send(c.pub, c.wallet, { to: c.p.auction!, abi: auctionAbi, functionName: 'onTokensReceived' });
  c.p.armTx = s.hash;
  c.gas += s.gasUsed;
  await c.persist();
}

export interface LiveState {
  head: bigint;
  started: boolean;
  clearingPriceQ96: bigint;
  currencyRaised: bigint;
  totalCleared: bigint;
  isGraduated: boolean;
  bids: bigint;
}

/** Fresh clearing price via the lens (simulated, no tx). Before start or funding the lens reverts CheckpointFailed. */
export async function readAuction(pub: Pub, auction: Address): Promise<LiveState> {
  const [head, bids] = await Promise.all([
    pub.getBlockNumber(),
    pub.readContract({ address: auction, abi: auctionAbi, functionName: 'nextBidId' })
  ]);
  try {
    const { result } = await pub.simulateContract({ address: CCA.lens, abi: lensAbi, functionName: 'state', args: [auction] });
    return {
      head,
      started: true,
      clearingPriceQ96: result.checkpoint.clearingPrice,
      currencyRaised: result.currencyRaised,
      totalCleared: result.totalCleared,
      isGraduated: result.isGraduated,
      bids
    };
  } catch (e) {
    if (revertReason(e) !== 'CheckpointFailed') throw e;
    const floor = await pub.readContract({ address: auction, abi: auctionAbi, functionName: 'floorPrice' });
    return { head, started: false, clearingPriceQ96: floor, currencyRaised: 0n, totalCleared: 0n, isGraduated: false, bids };
  }
}

export const checkpoint = (pub: Pub, wallet: Wallet, auction: Address) =>
  send(pub, wallet, { to: auction, abi: auctionAbi, functionName: 'checkpoint' });

export interface SettleProgress {
  finalCheckpointTx?: Hex;
  finalPriceQ96?: string;
  graduated?: boolean;
  totalSupply?: string;
  bidCount?: string;
  cursor?: string; // next bid id to exit and record
  exits?: Record<string, Hex>;
  fills?: { id: string; owner: Address; tokensFilled: string }[];
  // Rows without it read fills from bids().tokensFilled, which anyone can zero by claiming; they are rescanned.
  fillSource?: 'BidExited';
  claims?: Record<string, Hex>; // '0x' when someone else claimed first
  proceedsMicro?: string;
  sweepCurrencyTx?: Hex;
  sweepTokensTx?: Hex;
  winner?: Address | null;
  winnerTokens?: string;
  largest?: { owner: Address; tokens: string } | null;
  noWinnerReason?: string | null;
  gasUsed?: string;
  done?: boolean;
  // Bid id -> reverting exit attempts (one per tick) of a bid that may hold a fill.
  exitFailures?: Record<string, number>;
  // Bids whose exit keeps reverting (e.g. the refund receiver dissociated); settle proceeds without them only if deferralRisk allows.
  deferred?: Record<string, { owner: Address; reason: string }>;
  // Set while deferred bids could change the winner: the case needs an admin.
  blocked?: string;
}

/** Docket-worthy settle events, raised as they happen. */
export type SettleNote =
  | { event: 'CCA_EXIT_DEFERRED'; bidId: string; owner: Address; reason: string; refundOnly: boolean }
  | { event: 'CCA_SETTLE_BLOCKED'; reason: string; deferred: string[]; count: number };

// Per call: a flood of dust bids is worked off across ticks instead of starving the worker.
export const SETTLE_TX_BUDGET = 8;
export const SETTLE_READ_BUDGET = 250;
export const CLAIM_BATCH = 100;
// Ticks a possibly-filled bid's exit may revert before it is deferred.
export const MAX_EXIT_TICKS = 3;
const PERSIST_EVERY = 25;

type Fill = { owner: Address; tokensFilled: bigint };

type SettleArgs = {
  auction: Address;
  progress: SettleProgress;
  save: (p: SettleProgress) => Promise<void>;
  budget?: { txs: number; reads: number };
  notify?: (n: SettleNote) => Promise<void>;
};
type Fills = NonNullable<SettleProgress['fills']>;
type BidRow = { startBlock: bigint; exitedBlock: bigint; maxPrice: bigint; owner: Address; tokensFilled: bigint };
type FillMap = Map<string, Fills[number]>;

/** Shared state of one settleAuction call: budgets, gas and the block follow-up reads are pinned to. */
interface SettleCtx {
  pub: Pub;
  auction: Address;
  p: SettleProgress;
  gas: bigint;
  txs: number;
  reads: number;
  atBlock: bigint;
  persist: () => Promise<void>;
  notify: (n: SettleNote) => Promise<void>;
  tx: (call: { functionName: string; args?: readonly unknown[] }) => Promise<Sent>;
  read: <T>(functionName: string, args?: readonly unknown[]) => Promise<T>;
}

/**
 * After endBlock: final checkpoint, sweeps, exit every bid with hints, claim per owner, pick the winner.
 * Fills come from BidExited logs (emitted once per bid, immutable); bids().tokensFilled is zeroed by any
 * claimer and must not be trusted. Resumable via `save`; returns with done=false when the budget runs out.
 */
export async function settleAuction(pub: Pub, wallet: Wallet, x: SettleArgs) {
  const a = x.auction;
  const legacy = x.progress.fillSource !== 'BidExited';
  const p: SettleProgress = { exits: {}, claims: {}, ...x.progress, ...(legacy ? { fills: [], fillSource: 'BidExited' as const, cursor: '0' } : {}) };
  const [head, endBlock] = await Promise.all([pub.getBlockNumber(), pub.readContract({ address: a, abi: auctionAbi, functionName: 'endBlock' })]);
  if (head < endBlock) throw new Error(`auction ends at ${endBlock}, head ${head}`);
  const c = settleCtx(pub, wallet, x, p, head);
  const pause = async () => {
    p.done = false;
    await c.persist();
    return p;
  };

  if (!p.finalCheckpointTx) {
    p.finalCheckpointTx = (await c.tx({ functionName: 'checkpoint' })).hash;
    await c.persist();
  }
  if (p.graduated === undefined || !p.totalSupply || !p.bidCount) await readFinals(c);
  const finalPrice = BigInt(p.finalPriceQ96!);
  if (!p.sweepCurrencyTx && !(await sweepCurrency(c))) return pause();
  if (!p.sweepTokensTx && !(await sweepUnsold(c))) return pause();
  if (!(await exitBids(c, finalPrice))) return pause();
  if (p.blocked) await retryDeferred(c, finalPrice);
  if (await blockedByDeferred(c)) return pause();
  const ordered = orderedFills(p.fills ?? []);
  if (p.graduated && !(await claimTokens(c, ordered))) return pause();

  const pick = pickWinner({
    graduated: !!p.graduated,
    fills: ordered.map((f): BidFill => ({ id: BigInt(f.id), owner: f.owner, tokensFilled: BigInt(f.tokensFilled) })),
    totalSupply: BigInt(p.totalSupply!)
  });
  p.winner = pick.winner?.owner ?? null;
  p.winnerTokens = (pick.winner?.tokens ?? 0n).toString();
  p.largest = pick.largest && { owner: pick.largest.owner, tokens: pick.largest.tokens.toString() };
  p.noWinnerReason = pick.reason;
  p.done = true;
  await c.persist();
  return p;
}

function settleCtx(pub: Pub, wallet: Wallet, x: SettleArgs, p: SettleProgress, head: bigint): SettleCtx {
  const c: SettleCtx = {
    pub,
    auction: x.auction,
    p,
    gas: BigInt(p.gasUsed ?? '0'),
    txs: x.budget?.txs ?? SETTLE_TX_BUDGET,
    reads: x.budget?.reads ?? SETTLE_READ_BUDGET,
    atBlock: head,
    persist: async () => {
      p.gasUsed = c.gas.toString();
      await x.save({ ...p, exits: { ...p.exits }, claims: { ...p.claims }, fills: [...(p.fills ?? [])] });
    },
    notify: async (n) => x.notify?.(n),
    tx: async (call) => {
      const s = await send(pub, wallet, { to: x.auction, abi: auctionAbi, ...call });
      c.gas += s.gasUsed;
      c.atBlock = s.block;
      c.txs--;
      return s;
    },
    read: <T>(functionName: string, args: readonly unknown[] = []) =>
      retryLag(() => pub.readContract({ address: x.auction, abi: auctionAbi, functionName, args, blockNumber: c.atBlock } as never) as unknown as Promise<T>)
  };
  return c;
}

/** All final after the end checkpoint: no bids after endBlock, raised and clearing price fixed. */
async function readFinals(c: SettleCtx) {
  const [price, graduated, supply, n] = await Promise.all([
    c.read<bigint>('clearingPrice'),
    c.read<boolean>('isGraduated'),
    c.read<bigint>('totalSupply'),
    c.read<bigint>('nextBidId')
  ]);
  Object.assign(c.p, { finalPriceQ96: price.toString(), graduated, totalSupply: supply.toString(), bidCount: n.toString() });
  await c.persist();
}

/** Records the proceeds; false when the tx budget ran out first. */
async function sweepCurrency(c: SettleCtx) {
  const { p, auction: a } = c;
  if (!p.graduated) {
    // A failed auction keeps every bid refundable through exit; nothing is proceeds.
    p.proceedsMicro = '0';
    p.sweepCurrencyTx = '0x';
  } else {
    const sweptAt = await c.read<bigint>('sweepCurrencyBlock');
    if (sweptAt === 0n) {
      if (c.txs <= 0) return false;
      const s = await c.tx({ functionName: 'sweepCurrency' });
      p.sweepCurrencyTx = s.hash;
      p.proceedsMicro = sweptAmount(s.logs, a).toString();
    } else {
      // Swept before a crash: recover the amount (net of any protocol fee) from the log.
      const [log] = await retryLag(async () => {
        const l = await c.pub.getContractEvents({ address: a, abi: auctionAbi, eventName: 'CurrencySwept', fromBlock: sweptAt, toBlock: sweptAt, strict: true });
        if (!l.length) throw new Error(`no CurrencySwept at ${sweptAt}`);
        return l;
      });
      p.sweepCurrencyTx = log!.transactionHash;
      p.proceedsMicro = log!.args.currencyAmount.toString();
    }
  }
  await c.persist();
  return true;
}

/** False when the tx budget ran out first. */
async function sweepUnsold(c: SettleCtx) {
  const { p } = c;
  if ((await c.read<bigint>('sweepUnsoldTokensBlock')) !== 0n) p.sweepTokensTx = '0x';
  else {
    if (c.txs <= 0) return false;
    try {
      p.sweepTokensTx = (await c.tx({ functionName: 'sweepUnsoldTokens' })).hash;
    } catch (e) {
      if (!(e instanceof TxRevert && e.errorName === 'CannotSweepTokens')) throw e;
      p.sweepTokensTx = '0x';
    }
  }
  await c.persist();
  return true;
}

/** Exits and records every bid from the cursor on; false when a budget ran out. */
async function exitBids(c: SettleCtx, finalPrice: bigint) {
  const { p } = c;
  const fills = new Map((p.fills ?? []).map((f) => [f.id, f]));
  const loggedFill = exitLogReader(c);
  const n = BigInt(p.bidCount!);
  let sinceSave = 0;
  for (let id = BigInt(p.cursor ?? '0'); id < n; ) {
    if (c.reads-- <= 0) return false;
    const key = id.toString();
    const b = await c.read<BidRow>('bids', [id]);
    let fill: Fill;
    if (b.exitedBlock === 0n) {
      if (c.txs <= 0) return false;
      let s: Sent;
      try {
        s = await exitOne(c, id, b, finalPrice);
      } catch (e) {
        if (e instanceof TxRevert && e.errorName === 'BidAlreadyExited') {
          // Someone exited it after our pinned read: re-read it from the latest block.
          c.atBlock = await c.pub.getBlockNumber();
          continue;
        }
        if (!(e instanceof TxRevert) || !(await deferExit(c, key, b.owner, e))) throw e;
        id++;
        p.cursor = id.toString();
        await c.persist();
        continue;
      }
      p.exits![key] = s.hash;
      fill = exitedIn(s.logs, c.auction, id);
    } else {
      fill = await loggedFill(b.exitedBlock, id);
      if (fill.tokensFilled > 0n && b.tokensFilled === 0n) p.claims![key] ??= '0x';
    }
    recordFill(fills, key, b, fill);
    id++;
    p.cursor = id.toString();
    p.fills = [...fills.values()];
    if (p.exits![key] || ++sinceSave >= PERSIST_EVERY) {
      sinceSave = 0;
      await c.persist();
    }
  }
  await c.persist();
  return true;
}

function recordFill(fills: FillMap, key: string, b: BidRow, fill: Fill) {
  if (fill.owner.toLowerCase() !== b.owner.toLowerCase()) throw new Error(`BidExited owner mismatch for bid ${key}`);
  if (fill.tokensFilled > 0n) fills.set(key, { id: key, owner: b.owner, tokensFilled: fill.tokensFilled.toString() });
}

/**
 * Counts a reverting exit; true once the bid is deferred so the cursor can pass it. A failed auction's exit is a
 * refund with no fill and defers at once; a graduated one may hold a fill and defers after MAX_EXIT_TICKS ticks.
 */
async function deferExit(c: SettleCtx, key: string, owner: Address, e: TxRevert) {
  const { p } = c;
  const failures = (p.exitFailures?.[key] ?? 0) + 1;
  p.exitFailures = { ...p.exitFailures, [key]: failures };
  if (p.graduated && failures < MAX_EXIT_TICKS) {
    await c.persist();
    return false;
  }
  // Undecoded reverts carry a free-text message; keep the docket NOTE within one HCS message.
  const reason = e.errorName.slice(0, 160);
  p.deferred = { ...p.deferred, [key]: { owner, reason } };
  await c.notify({ event: 'CCA_EXIT_DEFERRED', bidId: key, owner, reason, refundOnly: !p.graduated });
  return true;
}

/** Retries deferred exits while they block the pick; a bid its owner exited meanwhile is read from its log. */
async function retryDeferred(c: SettleCtx, finalPrice: bigint) {
  const { p } = c;
  const fills: FillMap = new Map((p.fills ?? []).map((f) => [f.id, f]));
  const loggedFill = exitLogReader(c);
  for (const key of Object.keys(p.deferred ?? {})) {
    if (c.reads-- <= 0 || c.txs <= 0) return;
    const id = BigInt(key);
    const b = await c.read<BidRow>('bids', [id]);
    let fill: Fill;
    if (b.exitedBlock === 0n) {
      const s = await exitOne(c, id, b, finalPrice).catch((e: unknown) => {
        if (e instanceof TxRevert) return null;
        throw e;
      });
      if (!s) continue;
      p.exits![key] = s.hash;
      fill = exitedIn(s.logs, c.auction, id);
    } else {
      fill = await loggedFill(b.exitedBlock, id);
      if (fill.tokensFilled > 0n && b.tokensFilled === 0n) p.claims![key] ??= '0x';
    }
    recordFill(fills, key, b, fill);
    const { [key]: _, ...rest } = p.deferred!;
    p.deferred = rest;
    p.fills = [...fills.values()];
    await c.persist();
  }
}

/** True (and recorded once) while deferred exits could change the winner; clears a stale block otherwise. */
async function blockedByDeferred(c: SettleCtx) {
  const { p } = c;
  const deferred = Object.entries(p.deferred ?? {});
  const risk = deferralRisk({
    graduated: !!p.graduated,
    fills: (p.fills ?? []).map((f) => ({ id: BigInt(f.id), owner: f.owner, tokensFilled: BigInt(f.tokensFilled) })),
    totalSupply: BigInt(p.totalSupply!),
    deferredOwners: deferred.map(([, d]) => d.owner)
  });
  if (risk === null) {
    if (p.blocked) p.blocked = undefined;
    return false;
  }
  if (p.blocked !== risk) {
    p.blocked = risk;
    await c.notify({ event: 'CCA_SETTLE_BLOCKED', reason: risk, deferred: deferred.slice(0, 20).map(([id]) => id), count: deferred.length });
  }
  return true;
}

async function exitOne(c: SettleCtx, id: bigint, b: { startBlock: bigint; maxPrice: bigint }, finalPrice: bigint) {
  // Known risk (HTS currency): a bidder who dissociates USDC with 0 auto-associations makes this refund revert and stalls settle.
  // Not graduated: exitBid refunds any bid in full (CCA L499-502).
  if (!c.p.graduated || b.maxPrice > finalPrice) return c.tx({ functionName: 'exitBid', args: [id] });
  const h = await exitHints((blk) => c.read<CheckpointRow>('checkpoints', [blk]), b);
  return c.tx({ functionName: 'exitPartiallyFilledBid', args: [id, h.lastFull, h.outbid] });
}

/** Fill of a bid someone else exited, from its BidExited log; logs are cached per block. */
function exitLogReader(c: SettleCtx) {
  const byBlock = new Map<bigint, Map<bigint, Fill>>();
  return async (blk: bigint, id: bigint) => {
    const cached = byBlock.get(blk)?.get(id);
    if (cached) return cached;
    return retryLag(async () => {
      const logs = await c.pub.getContractEvents({ address: c.auction, abi: auctionAbi, eventName: 'BidExited', fromBlock: blk, toBlock: blk, strict: true });
      const m = new Map(logs.map((l) => [l.args.bidId, { owner: l.args.owner, tokensFilled: l.args.tokensFilled }]));
      const f = m.get(id);
      if (!f) throw new Error(`no BidExited for bid ${id} at block ${blk}`);
      byBlock.set(blk, m);
      return f;
    });
  };
}

/** Recorded fills deduped by bid id, in bid order. */
export function orderedFills(fills: Fills) {
  return [...new Map(fills.map((f) => [f.id, f])).values()].sort((l, r) => (BigInt(l.id) < BigInt(r.id) ? -1 : 1));
}

/** Unclaimed fills grouped per owner, since claimTokensBatch is per owner. */
export function pendingClaims(ordered: Fills, claims: Record<string, Hex>) {
  const pending = new Map<string, { owner: Address; ids: bigint[] }>();
  for (const f of ordered) {
    if (claims[f.id]) continue;
    const k = f.owner.toLowerCase();
    const e = pending.get(k) ?? { owner: f.owner, ids: [] };
    e.ids.push(BigInt(f.id));
    pending.set(k, e);
  }
  return pending;
}

/** Claims every pending fill; false when the tx budget ran out first. */
async function claimTokens(c: SettleCtx, ordered: Fills) {
  // Already-claimed ids just transfer 0, so a race costs gas, not a revert.
  for (const { owner, ids } of pendingClaims(ordered, c.p.claims!).values()) {
    for (let i = 0; i < ids.length; i += CLAIM_BATCH) {
      if (c.txs <= 0) return false;
      const chunk = ids.slice(i, i + CLAIM_BATCH);
      const s = await c.tx({ functionName: 'claimTokensBatch', args: [owner, chunk] });
      for (const id of chunk) c.p.claims![id.toString()] = s.hash;
      await c.persist();
    }
  }
  return true;
}

type CheckpointRow = { clearingPrice: bigint; next: bigint };

/** Fill of `id` from our own exit receipt. */
function exitedIn(logs: Log[], auction: Address, id: bigint): Fill {
  const ev = parseEventLogs({ abi: auctionAbi, eventName: 'BidExited', logs }).find(
    (l) => l.address.toLowerCase() === auction.toLowerCase() && l.args.bidId === id
  );
  if (!ev) throw new Error(`no BidExited for bid ${id} in exit receipt`);
  return { owner: ev.args.owner, tokensFilled: ev.args.tokensFilled };
}

function sweptAmount(logs: Log[], auction: Address) {
  const ev = parseEventLogs({ abi: auctionAbi, eventName: 'CurrencySwept', logs }).find((l) => l.address.toLowerCase() === auction.toLowerCase());
  if (!ev) throw new Error('no CurrencySwept in sweep receipt');
  return ev.args.currencyAmount;
}

/** exitPartiallyFilledBid hints for a bid after the end, or null when exitBid applies (maxPrice above the final price). */
export async function exitHintsFor(pub: Pub, auction: Address, id: bigint) {
  const [b, price] = await Promise.all([
    pub.readContract({ address: auction, abi: auctionAbi, functionName: 'bids', args: [id] }),
    pub.readContract({ address: auction, abi: auctionAbi, functionName: 'clearingPrice' })
  ]);
  if (b.maxPrice > price) return null;
  return exitHints((blk) => pub.readContract({ address: auction, abi: auctionAbi, functionName: 'checkpoints', args: [blk] }), b);
}

/** Initialized tick just below maxPrice, walking up from the floor (exact prevTickPrice hint). */
async function prevTickHint(pub: Pub, auction: Address, maxPrice: bigint) {
  let price = await pub.readContract({ address: auction, abi: auctionAbi, functionName: 'floorPrice' });
  for (let i = 0; i < 10_000; i++) {
    const { next } = await pub.readContract({ address: auction, abi: auctionAbi, functionName: 'ticks', args: [price] });
    if (next >= maxPrice) return price;
    price = next;
  }
  throw new Error('tick walk exceeded');
}

// type(IValidationHook).interfaceId: the interface has the single function validate.
export const VALIDATION_HOOK_INTERFACE_ID = toFunctionSelector('validate(uint256,uint128,address,address,bytes)');

export interface HookReading {
  hasCode: boolean;
  supportsValidationHook: boolean;
  requireEoaOwner: boolean;
  minBidAmount: bigint;
}

/**
 * Why a hook must not guard a new auction, or null. Without the owner key check any address (even keyless) can win
 * the identity; the minimum is compared in currency units so an 18-dp currency cannot reintroduce dust bids.
 */
export function hookProblem(hook: Address, r: HookReading, expectedMin: bigint, envName: string): string | null {
  if (hook === ZERO) return `${envName} is required for new auctions`;
  if (!r.hasCode) return `${envName} ${hook} has no code`;
  if (!r.supportsValidationHook) return `${envName} ${hook} does not report IValidationHook via ERC-165`;
  if (!r.requireEoaOwner) return `${envName} ${hook} does not require an EOA bid owner`;
  if (r.minBidAmount !== expectedMin) return `hook minBidAmount ${r.minBidAmount} != CCA_MIN_BID_MICRO ${expectedMin} in currency units`;
  return null;
}

/** Reads the hook's params from chain and throws unless it is a MinBidHook-like hook with the expected minimum. */
export async function verifyHook(pub: Pub, hook: Address, expectedMin: bigint, envName: string): Promise<Address> {
  const zero: HookReading = { hasCode: false, supportsValidationHook: false, requireEoaOwner: false, minBidAmount: 0n };
  let r = zero;
  if (hook !== ZERO) {
    const code = await retryLag(() => pub.getCode({ address: hook }));
    r = { ...zero, hasCode: !!code && code !== '0x' };
    if (r.hasCode) {
      const read = <T>(functionName: string, args: readonly unknown[] = []) =>
        retryLag(() => pub.readContract({ address: hook, abi: minBidHookAbi, functionName, args } as never) as unknown as Promise<T>);
      // A contract without these views is not our hook: treat a revert as "no".
      const [supports, eoa, min] = await Promise.all([
        read<boolean>('supportsInterface', [VALIDATION_HOOK_INTERFACE_ID]).catch(() => false),
        read<boolean>('requireEoaOwner').catch(() => false),
        read<bigint>('minBidAmount').catch(() => -1n)
      ]);
      r = { hasCode: true, supportsValidationHook: supports, requireEoaOwner: eoa, minBidAmount: min };
    }
  }
  const problem = hookProblem(hook, r, expectedMin, envName);
  if (problem) throw new Error(problem);
  return hook;
}

/** Sepolia hook from env (CCA_VALIDATION_HOOK, CCA_MIN_BID_MICRO), both required and verified on chain (USDC, 6 dp). */
export async function checkHook(pub: Pub, src: HookSrc = env): Promise<Address> {
  if (!src.CCA_VALIDATION_HOOK) throw new Error('CCA_VALIDATION_HOOK is required for new auctions');
  const { hook, minBidMicro } = hookConfig(src);
  if (minBidMicro === null) throw new Error('CCA_MIN_BID_MICRO is required with CCA_VALIDATION_HOOK');
  return verifyHook(pub, hook, minBidMicro, 'CCA_VALIDATION_HOOK');
}

/** The auction's own hook minimum (0 when it has none); read from chain so older hookless auctions still accept any size. */
export async function auctionMinBid(pub: Pub, auction: Address): Promise<bigint> {
  const hook = await pub.readContract({ address: auction, abi: auctionAbi, functionName: 'validationHook' });
  if (hook === ZERO) return 0n;
  return pub.readContract({ address: hook, abi: minBidHookAbi, functionName: 'minBidAmount' });
}

/** submitBid simulation hit BidMustBeAboveClearingPrice after the pre-check passed; carries the re-read price. */
export class BidBelowClearing extends TxRevert {
  constructor(
    readonly maxPriceQ96: bigint,
    readonly clearingPriceQ96: bigint,
    readonly tick: bigint
  ) {
    super('submitBid', 'BidMustBeAboveClearingPrice');
    this.message = `max price ${maxPriceQ96} no longer exceeds clearing ${clearingPriceQ96} (tick ${tick}): a bid landed after the pre-check; not re-bid`;
  }
}

/** The error placeBid surfaces for a submitBid failure: BidBelowClearing for the price race, anything else unchanged. */
export async function clearingRace(e: unknown, maxPriceQ96: bigint, tick: bigint, currentClearing: () => Promise<bigint>): Promise<unknown> {
  if (!(e instanceof TxRevert && e.errorName === 'BidMustBeAboveClearingPrice')) return e;
  // The lens misses bids in the block it simulates on, so the pre-check can pass and the simulation still revert.
  const price = await currentClearing().catch(() => null);
  return price === null ? e : new BidBelowClearing(maxPriceQ96, price, tick);
}

/**
 * Bidder side (demo bidders and scripts): Permit2 allowance, then a 5-arg submitBid with an exact tick hint.
 * Amounts are currency atomic units; `currency`/`tick` default to Sepolia USDC.
 */
export async function placeBid(
  pub: Pub,
  bidder: Wallet,
  auction: Address,
  amountMicro: bigint,
  maxPriceMicroPerShare: bigint,
  market: { currency: Address; tick: bigint } = { currency: CCA.usdc, tick: TICK }
) {
  const owner = bidder.account.address;
  const maxPrice = atomicToQ96(maxPriceMicroPerShare, market.tick);
  const { clearingPriceQ96, started } = await readAuction(pub, auction);
  if (!started) throw new Error('auction not started or not funded');
  if (maxPrice <= clearingPriceQ96) throw new Error(`max price must exceed clearing ${clearingPriceQ96} (tick ${market.tick})`);
  const minBid = await auctionMinBid(pub, auction);
  if (amountMicro < minBid) throw new Error(`bid ${amountMicro} below the auction minimum ${minBid} micro-USDC`);
  const hashes: Hex[] = [];
  const allowance = await pub.readContract({ address: market.currency, abi: erc20Abi, functionName: 'allowance', args: [owner, CCA.permit2] });
  if (allowance < amountMicro) {
    // HTS facades hold int64 allowances and revert on maxUint256 (CONTRACT_EXECUTION_EXCEPTION); approve the bid exactly.
    const amount = isLongZero(market.currency) ? amountMicro : maxUint256;
    hashes.push((await send(pub, bidder, { to: market.currency, abi: erc20Abi, functionName: 'approve', args: [CCA.permit2, amount] })).hash);
  }
  // Permit2 stores expiration 0 as "this block only"; use chain time plus an hour.
  const exp = Number((await pub.getBlock()).timestamp) + 3600;
  hashes.push(
    (await send(pub, bidder, { to: CCA.permit2, abi: permit2Abi, functionName: 'approve', args: [market.currency, auction, amountMicro, exp] })).hash
  );
  const prev = await prevTickHint(pub, auction, maxPrice);
  const s = await send(pub, bidder, { to: auction, abi: auctionAbi, functionName: 'submitBid', args: [maxPrice, amountMicro, owner, prev, '0x'] }).catch(
    async (e: unknown) => {
      throw await clearingRace(e, maxPrice, market.tick, async () => (await readAuction(pub, auction)).clearingPriceQ96);
    }
  );
  hashes.push(s.hash);
  const [ev] = parseEventLogs({ abi: auctionAbi, eventName: 'BidSubmitted', logs: s.logs });
  if (!ev) throw new Error(`no BidSubmitted in ${s.hash}`);
  return { bidId: ev.args.id, maxPriceQ96: maxPrice, hashes, bidTx: s.hash };
}
