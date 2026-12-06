// Pure CCA bid math, mirroring backend/src/modules/settlement/cca-params.ts (shares have 18 decimals).
export const Q96 = 2n ** 96n
export const SHARE_UNIT = 10n ** 18n
const MAX_UINT128 = 2n ** 128n - 1n

/** Currency atomic units per whole share to Q96, snapped down to the tick grid and at least one tick. */
export function atomicToQ96(atomicPerShare: bigint, tick: bigint): bigint {
  if (atomicPerShare < 0n || tick <= 0n)
    throw new Error('invalid price or tick')
  const q = (atomicPerShare * Q96) / SHARE_UNIT
  const snapped = q - (q % tick)
  return snapped < tick ? tick : snapped
}

/** Q96 back to currency atomic units per whole share, rounded up so a display never reads below the real price. */
export const q96ToAtomic = (q96: bigint) => (q96 * SHARE_UNIT + Q96 - 1n) / Q96

export type BidProblem =
  | 'AMOUNT_ZERO'
  | 'AMOUNT_TOO_LARGE'
  | 'BELOW_MIN_BID'
  | 'PRICE_NOT_ABOVE_CLEARING'
  | 'INSUFFICIENT_BALANCE'
  | 'NOT_STARTED'
  | 'ENDED'

export const PROBLEM_TEXT: Record<BidProblem, string> = {
  AMOUNT_ZERO: 'Enter an amount above zero.',
  AMOUNT_TOO_LARGE: 'That amount is too large.',
  BELOW_MIN_BID: 'The amount is below the auction minimum bid.',
  PRICE_NOT_ABOVE_CLEARING:
    'The maximum price must be above the current clearing price.',
  INSUFFICIENT_BALANCE:
    'Your wallet does not hold that much of the bid currency.',
  NOT_STARTED: 'The auction has not started yet.',
  ENDED: 'The auction has ended.',
}

/** Client-side checks that mirror the contract and the hook; the simulation is still the final word. */
export function checkBid(p: {
  amount: bigint
  maxPriceQ96: bigint
  clearingQ96: bigint
  minBid: bigint
  balance: bigint | null
  head: bigint
  startBlock: bigint
  endBlock: bigint
}): Array<BidProblem> {
  const out: Array<BidProblem> = []
  if (p.amount <= 0n) out.push('AMOUNT_ZERO')
  else if (p.amount > MAX_UINT128) out.push('AMOUNT_TOO_LARGE')
  else if (p.amount < p.minBid) out.push('BELOW_MIN_BID')
  if (p.maxPriceQ96 <= p.clearingQ96) out.push('PRICE_NOT_ABOVE_CLEARING')
  if (p.balance !== null && p.amount > p.balance)
    out.push('INSUFFICIENT_BALANCE')
  if (p.head < p.startBlock) out.push('NOT_STARTED')
  if (p.head >= p.endBlock) out.push('ENDED')
  return out
}

export type BidStep = 'APPROVE_TOKEN' | 'APPROVE_PERMIT2' | 'SUBMIT_BID'

/** Which transactions are still needed. Approvals are exact, never unlimited. */
export function planBid(p: {
  amount: bigint
  tokenAllowanceToPermit2: bigint
  permit2Amount: bigint
  permit2Expiration: bigint
  nowSec: bigint
}): Array<BidStep> {
  const steps: Array<BidStep> = []
  if (p.tokenAllowanceToPermit2 < p.amount) steps.push('APPROVE_TOKEN')
  // Keep a margin so the allowance cannot lapse between the approval and the bid.
  if (p.permit2Amount < p.amount || p.permit2Expiration <= p.nowSec + 120n)
    steps.push('APPROVE_PERMIT2')
  steps.push('SUBMIT_BID')
  return steps
}

/** Names of auction and hook custom errors to plain English. */
export const REVERT_TEXT: Record<string, string> = {
  BidMustBeAboveClearingPrice:
    'Your maximum price is no longer above the clearing price. Raise it and try again.',
  BidBelowMinimum: 'The amount is below the hook minimum bid.',
  OwnerNotEOA: 'The bid owner must be a plain wallet, not a smart account.',
  AuctionNotStarted: 'The auction has not started yet.',
  AuctionIsOver: 'The auction has ended.',
  TokensNotReceived: 'The auction has not been funded with shares yet.',
  InvalidBidPriceTooHigh: 'The maximum price is above what the auction allows.',
  BidAmountTooSmall: 'The amount is too small.',
  ValidationHookCallFailed: 'The auction hook rejected this bid.',
}

export function revertText(name: string | null | undefined): string | null {
  return name ? (REVERT_TEXT[name] ?? null) : null
}
