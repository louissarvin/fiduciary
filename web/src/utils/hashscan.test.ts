import { describe, expect, it } from 'vitest'
import { hashscan, normalizeTxId, safeHashscanUrl } from './hashscan'

describe('hashscan', () => {
  it('builds links only for well-formed ids', () => {
    expect(hashscan.account('0.0.1234')).toBe(
      'https://hashscan.io/testnet/account/0.0.1234',
    )
    expect(hashscan.account('0.0.1234/../../x')).toBeNull()
    // HashScan has no per-message page: link the posting transaction, or the topic.
    expect(hashscan.message('0.0.55', '1796562173.155989611')).toBe(
      'https://hashscan.io/testnet/transaction/1796562173.155989611',
    )
    expect(hashscan.message('0.0.55', '0.0.7@1796562167.675526849')).toBe(
      'https://hashscan.io/testnet/transaction/0.0.7-1796562167-675526849',
    )
    expect(hashscan.message('0.0.55')).toBe(
      'https://hashscan.io/testnet/topic/0.0.55',
    )
  })

  it('normalizes SDK transaction ids', () => {
    expect(normalizeTxId('0.0.10349667@1796454943.846050325')).toBe(
      '0.0.10349667-1796454943-846050325',
    )
    expect(normalizeTxId('javascript:alert(1)')).toBeNull()
  })

  it('trusts only HashScan testnet urls', () => {
    expect(
      safeHashscanUrl('https://hashscan.io/testnet/account/0.0.1'),
    ).not.toBeNull()
    expect(safeHashscanUrl('https://hashscan.io.evil.com/testnet/x')).toBeNull()
    expect(safeHashscanUrl('javascript:alert(1)')).toBeNull()
    expect(safeHashscanUrl('http://hashscan.io/testnet/x')).toBeNull()
  })
})
