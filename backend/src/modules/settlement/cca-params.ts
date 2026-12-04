import { concatHex, encodeAbiParameters, encodePacked, isAddress, parseAbiParameters, stringToHex, type Address, type Hex } from 'viem';
import { z } from 'zod';

// Pure CCA encodings, mirroring contracts/script/CreateAuction.s.sol (research/25 section 3.2).

export const CCA = {
  factory: '0x000000001F26a0044BaA66024e7b6599c61963F8',
  lens: '0xc3C65F5453A3674aDb693cbdA3C842545cD30f53',
  permit2: '0x000000000022D473030F116dDEE9F6B43aC78BA3',
  usdc: '0x1c7D4B196Cb0C7B01d743Fbc6116a902379C7238'
} as const satisfies Record<string, Address>;

export const Q96 = 2n ** 96n;
// 0.0001 USDC per whole share (USDC 6 dp, shares 18 dp).
export const TICK = Q96 / 10n ** 16n;
export const SHARE_UNIT = 10n ** 18n;
export const MPS_TOTAL = 10_000_000n;
export const START_DELAY_BLOCKS = 5n;
// A resumed create rebuilds params when the head is this close to startBlock: create, fund and arm need ~3 blocks.
export const START_SAFETY_BLOCKS = 3n;
const MAX_UINT128 = 2n ** 128n - 1n;
export const ZERO: Address = '0x0000000000000000000000000000000000000000';

/** Micro-USDC per whole share to Q96, snapped down to the tick grid and at least one tick. */
export const microUsdcToQ96 = (microPerShare: bigint): bigint => atomicToQ96(microPerShare, TICK);

/** Currency atomic units per whole share to Q96, snapped down to `tick` and at least one tick. */
export function atomicToQ96(atomicPerShare: bigint, tick: bigint): bigint {
  if (atomicPerShare < 0n) throw new Error('negative price');
  const q = (atomicPerShare * Q96) / SHARE_UNIT;
  const snapped = q - (q % tick);
  return snapped < tick ? tick : snapped;
}

/** Q96 to micro-USDC per whole share. Floor reads snapped prices one micro low, so displays use ceil. */
export const q96ToMicroUsdc = (q96: bigint, round: 'floor' | 'ceil' = 'floor') =>
  round === 'floor' ? (q96 * SHARE_UNIT) / Q96 : (q96 * SHARE_UNIT + Q96 - 1n) / Q96;

/** "1.234567" from micro-USDC. */
export const fmtUsdc = (micro: bigint) => `${micro / 1_000_000n}.${(micro % 1_000_000n).toString().padStart(6, '0')}`;

/** Decimal USD string ("50", "0.5", "12.345678") to micro-USDC, truncating beyond 6 dp. */
export function usdToMicro(usd: string): bigint {
  const m = /^(\d{1,12})(?:\.(\d+))?$/.exec(usd.trim());
  if (!m) throw new Error(`bad USD amount ${usd}`);
  return BigInt(m[1]!) * 1_000_000n + BigInt((m[2] ?? '').slice(0, 6).padEnd(6, '0'));
}

/** Flat release: mps(uint24) + blockDelta(uint40) steps; the last block absorbs rounding so the total is 1e7. */
export function flatSteps(duration: bigint): Hex {
  if (duration < 2n || duration > 1_000_000n) throw new Error('duration out of range');
  const mps = MPS_TOTAL / duration;
  const last = MPS_TOTAL - mps * (duration - 1n);
  return concatHex([
    encodePacked(['uint24', 'uint40'], [Number(mps), Number(duration - 1n)]),
    encodePacked(['uint24', 'uint40'], [Number(last), 1])
  ]);
}

/** Decodes steps back to [mps, blocks] pairs (tests and docket display). */
export function decodeSteps(data: Hex): [number, bigint][] {
  const raw = data.slice(2);
  const out: [number, bigint][] = [];
  for (let i = 0; i < raw.length; i += 16) out.push([parseInt(raw.slice(i, i + 6), 16), BigInt(`0x${raw.slice(i + 6, i + 16)}`)]);
  return out;
}

export const AUCTION_PARAMS_ABI = parseAbiParameters(
  '(address currency, address tokensRecipient, address fundsRecipient, uint64 startBlock, uint64 endBlock, uint64 claimBlock, uint256 tickSpacing, address validationHook, uint256 floorPrice, uint128 requiredCurrencyRaised, bytes auctionStepsData)'
);

export interface AuctionParams {
  currency: Address;
  tokensRecipient: Address;
  fundsRecipient: Address;
  startBlock: bigint;
  endBlock: bigint;
  claimBlock: bigint;
  tickSpacing: bigint;
  validationHook: Address;
  floorPrice: bigint;
  requiredCurrencyRaised: bigint;
  auctionStepsData: Hex;
}

/** Currency units (micro-USDC on Sepolia) the full supply raises at `floorQ96`, rounded down; CCA graduates only at or above this. */
export function requiredRaisedMicro(supply: bigint, floorQ96: bigint) {
  const r = (supply * floorQ96) / Q96;
  if (r > MAX_UINT128) throw new Error('required raise over uint128');
  return r;
}

/** True when an undeployed auction's saved startBlock is too close (or past) to still create, fund and arm in time. */
export const startBlockStale = (head: bigint, startBlock: bigint, safety = START_SAFETY_BLOCKS) => head + safety >= startBlock;

const HookEnv = z
  .object({
    CCA_VALIDATION_HOOK: z.string().refine((a) => isAddress(a, { strict: false }), 'not an address').optional(),
    CCA_MIN_BID_MICRO: z.string().regex(/^\d{1,15}$/).transform(BigInt).optional()
  })
  .refine((e) => !e.CCA_MIN_BID_MICRO || e.CCA_VALIDATION_HOOK, 'CCA_MIN_BID_MICRO needs CCA_VALIDATION_HOOK');

export interface HookConfig {
  hook: Address;
  /** Expected MinBidHook.minBidAmount; null skips the on-chain cross-check. */
  minBidMicro: bigint | null;
}

/** The env keys hookConfig reads; kept apart from main-config so this module loads without the backend env. */
export type HookSrc = { CCA_VALIDATION_HOOK?: string; CCA_MIN_BID_MICRO?: string };

/** MinBidHook wiring (contracts/src/MinBidHook.sol) from env keys; unset means no hook, as before. */
export function hookConfig(src: HookSrc): HookConfig {
  const e = HookEnv.parse({ CCA_VALIDATION_HOOK: src.CCA_VALIDATION_HOOK || undefined, CCA_MIN_BID_MICRO: src.CCA_MIN_BID_MICRO || undefined });
  return { hook: (e.CCA_VALIDATION_HOOK as Address | undefined) ?? ZERO, minBidMicro: e.CCA_MIN_BID_MICRO ?? null };
}

/** Non-Sepolia market: currency, its tick and the chain's start lead. Absent means Sepolia USDC, unchanged. */
export interface Market {
  currency: Address;
  /** Floor per whole share in currency atomic units. */
  floorAtomicPerShare: bigint;
  tick: bigint;
  startDelayBlocks: bigint;
  /** CCA factory to create through; absent means the canonical CCA.factory. */
  factory?: Address;
}

export function buildAuctionParams(p: {
  trustee: Address;
  supply: bigint;
  floorMicroPerShare: bigint;
  duration: bigint;
  head: bigint;
  validationHook?: Address;
  market?: Market;
}): AuctionParams {
  const m = p.market;
  const startBlock = p.head + (m?.startDelayBlocks ?? START_DELAY_BLOCKS);
  const floorPrice = m ? atomicToQ96(m.floorAtomicPerShare, m.tick) : microUsdcToQ96(p.floorMicroPerShare);
  return {
    currency: m?.currency ?? CCA.usdc,
    tokensRecipient: p.trustee,
    fundsRecipient: p.trustee,
    startBlock,
    endBlock: startBlock + p.duration,
    claimBlock: startBlock + p.duration,
    tickSpacing: m?.tick ?? TICK,
    validationHook: p.validationHook ?? ZERO,
    floorPrice,
    // Without this a single dust bid graduates the auction and wins the identity.
    requiredCurrencyRaised: requiredRaisedMicro(p.supply, floorPrice),
    auctionStepsData: flatSteps(p.duration)
  };
}

export const encodeAuctionConfig = (p: AuctionParams) => encodeAbiParameters(AUCTION_PARAMS_ABI, [p]);

/** Case id as bytes32 (cuid fits); used as SuccessorShares.caseId and the factory salt. */
export const caseIdToBytes32 = (caseId: string) => {
  if (new TextEncoder().encode(caseId).length > 32) throw new Error('case id over 32 bytes');
  return stringToHex(caseId, { size: 32 });
};

/** Per-share floor from the decision's total going-concern floor. */
export function floorPerShareMicro(auctionFloorUsd: string, supplyShares: bigint) {
  if (supplyShares <= 0n) throw new Error('bad supply');
  return usdToMicro(auctionFloorUsd) / supplyShares;
}

export interface BidFill {
  id: bigint;
  owner: Address;
  tokensFilled: bigint;
}

/** Owner with the most filled tokens across bids; ties go to the earliest bid. Null if nothing filled. */
export function largestHolder(fills: BidFill[]): { owner: Address; tokens: bigint } | null {
  const totals = new Map<string, { owner: Address; tokens: bigint; first: bigint }>();
  for (const f of fills) {
    const k = f.owner.toLowerCase();
    const t = totals.get(k) ?? { owner: f.owner, tokens: 0n, first: f.id };
    t.tokens += f.tokensFilled;
    if (f.id < t.first) t.first = f.id;
    totals.set(k, t);
  }
  let best: { owner: Address; tokens: bigint; first: bigint } | null = null;
  for (const t of totals.values()) {
    if (t.tokens === 0n) continue;
    if (!best || t.tokens > best.tokens || (t.tokens === best.tokens && t.first < best.first)) best = t;
  }
  return best && { owner: best.owner, tokens: best.tokens };
}

export type WinnerPick = { winner: { owner: Address; tokens: bigint } | null; largest: { owner: Address; tokens: bigint } | null; reason: string | null };

/**
 * The identity goes only to an owner holding a strict majority of the total supply, so a fragmented
 * auction cannot hand control to a minority stake. Fills must come from BidExited logs, never bids().
 */
export function pickWinner(x: { graduated: boolean; fills: BidFill[]; totalSupply: bigint }): WinnerPick {
  const largest = largestHolder(x.fills);
  if (!x.graduated) return { winner: null, largest, reason: 'auction did not reach its required raise; bids refunded' };
  if (!largest) return { winner: null, largest, reason: 'no filled bids' };
  if (largest.tokens * 2n <= x.totalSupply) return { winner: null, largest, reason: 'no bidder holds a majority of the shares' };
  return { winner: largest, largest, reason: null };
}

/**
 * Why bids whose exit is deferred (fill unknown) could still change pickWinner, or null when the pick holds whatever
 * they filled. Bound used: all fills together never exceed the supply (CCA rounds fills down).
 */
export function deferralRisk(x: { graduated: boolean; fills: BidFill[]; totalSupply: bigint; deferredOwners: Address[] }): string | null {
  // A failed auction refunds every bid in full: deferred bids filled nothing and there is no winner.
  if (!x.graduated || !x.deferredOwners.length) return null;
  // A strict majority holder stays the only one; deferred fills can only add to it.
  if (pickWinner(x).winner) return null;
  const known = x.fills.reduce((s, f) => s + f.tokensFilled, 0n);
  const unknown = x.totalSupply > known ? x.totalSupply - known : 0n;
  for (const owner of new Set(x.deferredOwners.map((o) => o.toLowerCase()))) {
    const own = x.fills.filter((f) => f.owner.toLowerCase() === owner).reduce((s, f) => s + f.tokensFilled, 0n);
    if ((own + unknown) * 2n > x.totalSupply) return `deferred exit of ${owner} could still give it a majority`;
  }
  return null;
}

export interface CheckpointLink {
  clearingPrice: bigint;
  next: bigint;
}
export const MAX_BLOCK = 2n ** 64n - 1n;

/**
 * exitPartiallyFilledBid hints: last checkpoint strictly below maxPrice, and the first strictly above it (0 if none).
 * `read` fetches a checkpoint by block; walks the linked list from the bid's start block.
 */
export async function exitHints(
  read: (block: bigint) => Promise<CheckpointLink>,
  bid: { startBlock: bigint; maxPrice: bigint },
  maxSteps = 10_000
) {
  let blk = bid.startBlock;
  let lastFull = 0n;
  for (let i = 0; i < maxSteps; i++) {
    const cp = await read(blk);
    if (cp.clearingPrice < bid.maxPrice) lastFull = blk;
    else if (cp.clearingPrice > bid.maxPrice) return { lastFull, outbid: blk };
    if (cp.next === MAX_BLOCK) return { lastFull, outbid: 0n };
    blk = cp.next;
  }
  throw new Error('checkpoint walk exceeded');
}
