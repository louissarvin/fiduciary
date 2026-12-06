import {
  Contract,
  
  JsonRpcProvider,
  ZeroAddress
} from 'ethers'
import { queryOptions } from '@tanstack/react-query'
import { hederaProvider } from './erc8004'
import type {ContractRunner} from 'ethers';
import { config } from '@/config'
import { CCA, HEDERA, SEPOLIA } from '@/lib/chains'

// Subset of the Uniswap CCA v2.1 auction ABI plus the lens, hook and Permit2 (same as backend cca.ts).
export const AUCTION_ABI = [
  'function submitBid(uint256 maxPrice, uint128 amount, address owner, uint256 prevTickPrice, bytes hookData) payable returns (uint256)',
  'function clearingPrice() view returns (uint256)',
  'function floorPrice() view returns (uint256)',
  'function tickSpacing() view returns (uint256)',
  'function ticks(uint256) view returns (uint256 next, uint256 currencyDemandQ96)',
  'function nextBidId() view returns (uint256)',
  'function startBlock() view returns (uint64)',
  'function endBlock() view returns (uint64)',
  'function currency() view returns (address)',
  'function validationHook() view returns (address)',
  'event BidSubmitted(uint256 indexed id, address indexed owner, uint256 price, uint128 amount)',
  'error BidMustBeAboveClearingPrice()',
  'error AuctionNotStarted()',
  'error AuctionIsOver()',
  'error TokensNotReceived()',
  'error InvalidBidPriceTooHigh(uint256 maxPriceQ96, uint256 maxBidPriceQ96)',
  'error BidAmountTooSmall()',
  'error ValidationHookCallFailed(bytes reason)',
  'error BidBelowMinimum(uint128 amount, uint128 minimum)',
  'error OwnerNotEOA(address owner)',
]
const LENS_ABI = [
  'function state(address auction) returns (tuple(tuple(uint256 clearingPrice, uint256 currencyRaisedAtClearingPriceQ96X7, uint256 cumulativeMpsPerPrice, uint24 cumulativeMps, uint64 prev, uint64 next) checkpoint, uint256 currencyRaised, uint256 totalCleared, bool isGraduated))',
  'error CheckpointFailed()',
]
const HOOK_ABI = ['function minBidAmount() view returns (uint128)']
export const ERC20_ABI = [
  'function symbol() view returns (string)',
  'function decimals() view returns (uint8)',
  'function balanceOf(address) view returns (uint256)',
  'function allowance(address owner, address spender) view returns (uint256)',
  'function approve(address spender, uint256 amount) returns (bool)',
]
export const PERMIT2_ABI = [
  'function allowance(address owner, address token, address spender) view returns (uint160 amount, uint48 expiration, uint48 nonce)',
  'function approve(address token, address spender, uint160 amount, uint48 expiration)',
]

let sepolia: JsonRpcProvider | null = null
export function providerFor(chainId: number): JsonRpcProvider | null {
  if (chainId === SEPOLIA.chainId)
    return (sepolia ??= new JsonRpcProvider(
      config.sepoliaRpcUrl,
      SEPOLIA.chainId,
      { staticNetwork: true },
    ))
  if (chainId === HEDERA.chainId) return hederaProvider()
  return null
}

export type ChainAuction = {
  head: bigint
  startBlock: bigint
  endBlock: bigint
  started: boolean
  clearingQ96: bigint
  floorQ96: bigint
  tick: bigint
  currencyRaised: bigint
  isGraduated: boolean
  bids: bigint
  hook: string | null
  minBid: bigint
  currency: { address: string; symbol: string; decimals: number }
}

/** Direct reads: auction getters, the lens for a fresh clearing price, the hook minimum and the currency. */
export async function readChainAuction(
  chainId: number,
  auction: string,
): Promise<ChainAuction> {
  const provider = providerFor(chainId)
  if (!provider) throw new Error(`Chain ${chainId} is not supported here.`)
  const a = new Contract(auction, AUCTION_ABI, provider)
  const lens = new Contract(CCA.lens, LENS_ABI, provider)
  const [head, startBlock, endBlock, floorQ96, tick, bids, hook, currencyAddr] =
    await Promise.all([
      provider.getBlockNumber().then(BigInt),
      a.getFunction('startBlock')() as Promise<bigint>,
      a.getFunction('endBlock')() as Promise<bigint>,
      a.getFunction('floorPrice')() as Promise<bigint>,
      a.getFunction('tickSpacing')() as Promise<bigint>,
      a.getFunction('nextBidId')() as Promise<bigint>,
      a.getFunction('validationHook')() as Promise<string>,
      a.getFunction('currency')() as Promise<string>,
    ])
  const token = new Contract(currencyAddr, ERC20_ABI, provider)
  const [symbol, decimals, minBid] = await Promise.all([
    token.getFunction('symbol')() as Promise<string>,
    token.getFunction('decimals')().then(Number),
    hook === ZeroAddress
      ? Promise.resolve(0n)
      : (new Contract(hook, HOOK_ABI, provider).getFunction(
          'minBidAmount',
        )() as Promise<bigint>),
  ])
  let started = true
  let clearingQ96 = floorQ96
  let currencyRaised = 0n
  let isGraduated = false
  try {
    const s = await lens.getFunction('state').staticCall(auction)
    clearingQ96 = s.checkpoint.clearingPrice
    currencyRaised = s.currencyRaised
    isGraduated = s.isGraduated
  } catch {
    // The lens reverts CheckpointFailed before the auction starts or is funded.
    started = false
  }
  return {
    head,
    startBlock,
    endBlock,
    started,
    clearingQ96,
    floorQ96,
    tick,
    currencyRaised,
    isGraduated,
    bids,
    hook: hook === ZeroAddress ? null : hook,
    minBid,
    currency: { address: currencyAddr, symbol: symbol.slice(0, 12), decimals },
  }
}

export const chainAuctionQuery = (
  chainId: number | null | undefined,
  auction: string | null | undefined,
) =>
  queryOptions({
    queryKey: ['cca-chain', chainId, auction],
    enabled: !!chainId && !!auction && /^0x[0-9a-fA-F]{40}$/.test(auction),
    queryFn: () => readChainAuction(chainId!, auction!),
    refetchInterval: 12_000,
    retry: 1,
  })

/** Initialized tick just below maxPrice, walking up from the floor (the exact prevTickPrice hint). */
export async function prevTickHint(
  runner: ContractRunner,
  auction: string,
  floorQ96: bigint,
  maxPriceQ96: bigint,
) {
  const a = new Contract(auction, AUCTION_ABI, runner)
  let price = floorQ96
  for (let i = 0; i < 2_000; i++) {
    const t = (await a.getFunction('ticks')(price)) as { next: bigint }
    if (t.next >= maxPriceQ96) return price
    price = t.next
  }
  throw new Error('The tick list is too long to walk from the browser.')
}
