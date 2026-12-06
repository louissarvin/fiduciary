import { describe, expect, it } from 'vitest'
import {
  Q96,
  atomicToQ96,
  checkBid,
  planBid,
  q96ToAtomic,
  revertText,
} from './ccaMath'

// Backend TICK: 0.0001 USDC per whole share.
const TICK = Q96 / 10n ** 16n

describe('atomicToQ96', () => {
  it('snaps down to the tick grid and floors at one tick', () => {
    const q = atomicToQ96(500_000n, TICK) // 0.5 USDC per share
    expect(q % TICK).toBe(0n)
    expect(q96ToAtomic(q)).toBeGreaterThanOrEqual(499_999n)
    expect(q96ToAtomic(q)).toBeLessThanOrEqual(500_000n)
    expect(atomicToQ96(0n, TICK)).toBe(TICK)
    expect(atomicToQ96(1n, TICK)).toBe(TICK)
  })
  it('is monotonic and rejects bad input', () => {
    expect(atomicToQ96(2_000_000n, TICK)).toBeGreaterThan(
      atomicToQ96(1_000_000n, TICK),
    )
    expect(() => atomicToQ96(-1n, TICK)).toThrow()
    expect(() => atomicToQ96(1n, 0n)).toThrow()
  })
})

const base = {
  amount: 5_000_000n,
  maxPriceQ96: 10n * TICK,
  clearingQ96: 5n * TICK,
  minBid: 1_000_000n,
  balance: 10_000_000n,
  head: 100n,
  startBlock: 50n,
  endBlock: 500n,
}

describe('checkBid', () => {
  it('passes a valid bid', () => expect(checkBid(base)).toEqual([]))
  it('flags the minimum bid exactly at the boundary', () => {
    expect(checkBid({ ...base, amount: 999_999n })).toContain('BELOW_MIN_BID')
    expect(checkBid({ ...base, amount: 1_000_000n })).toEqual([])
  })
  it('requires a price strictly above clearing', () => {
    expect(checkBid({ ...base, maxPriceQ96: base.clearingQ96 })).toContain(
      'PRICE_NOT_ABOVE_CLEARING',
    )
    expect(checkBid({ ...base, maxPriceQ96: base.clearingQ96 + TICK })).toEqual(
      [],
    )
  })
  it('flags balance, zero, overflow and the auction window', () => {
    expect(checkBid({ ...base, balance: 1n })).toContain('INSUFFICIENT_BALANCE')
    expect(checkBid({ ...base, balance: null })).toEqual([])
    expect(checkBid({ ...base, amount: 0n })).toContain('AMOUNT_ZERO')
    expect(checkBid({ ...base, amount: 2n ** 128n })).toContain(
      'AMOUNT_TOO_LARGE',
    )
    expect(checkBid({ ...base, head: 10n })).toContain('NOT_STARTED')
    expect(checkBid({ ...base, head: 500n })).toContain('ENDED')
  })
})

describe('planBid', () => {
  const none = {
    amount: 5n,
    tokenAllowanceToPermit2: 0n,
    permit2Amount: 0n,
    permit2Expiration: 0n,
    nowSec: 1_000n,
  }
  it('needs both approvals then the bid from a clean wallet', () => {
    expect(planBid(none)).toEqual([
      'APPROVE_TOKEN',
      'APPROVE_PERMIT2',
      'SUBMIT_BID',
    ])
  })
  it('skips approvals that already cover the amount', () => {
    expect(
      planBid({
        ...none,
        tokenAllowanceToPermit2: 5n,
        permit2Amount: 5n,
        permit2Expiration: 5_000n,
      }),
    ).toEqual(['SUBMIT_BID'])
  })
  it('renews a Permit2 allowance that is about to expire', () => {
    expect(
      planBid({
        ...none,
        tokenAllowanceToPermit2: 5n,
        permit2Amount: 5n,
        permit2Expiration: 1_100n,
      }),
    ).toEqual(['APPROVE_PERMIT2', 'SUBMIT_BID'])
  })
})

describe('revertText', () => {
  it('maps known errors', () => {
    expect(revertText('BidMustBeAboveClearingPrice')).toMatch(/clearing/)
    expect(revertText('Nope')).toBeNull()
    expect(revertText(null)).toBeNull()
  })
})
