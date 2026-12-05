import { describe, expect, it } from 'vitest'
import { fromAtomic, toAtomic } from './units'

describe('toAtomic', () => {
  it('converts exactly', () => {
    expect(toAtomic('1.5', 6)).toBe('1500000')
    expect(toAtomic('0.00000001', 8)).toBe('1')
    expect(toAtomic('100', 8)).toBe('10000000000')
  })
  it('rejects zero, excess precision and junk', () => {
    expect(toAtomic('0', 6)).toBeNull()
    expect(toAtomic('0.0000001', 6)).toBeNull()
    expect(toAtomic('-1', 6)).toBeNull()
    expect(toAtomic('1e3', 6)).toBeNull()
    expect(toAtomic('', 6)).toBeNull()
  })
})

describe('fromAtomic', () => {
  it('formats without float error', () => {
    expect(fromAtomic(1_500_000n, 6)).toBe('1.5')
    expect(fromAtomic(1n, 8)).toBe('0.00000001')
    expect(fromAtomic(2_000_000n, 6)).toBe('2')
  })
})
