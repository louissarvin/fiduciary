import { describe, expect, it } from 'vitest'
import { AGENT_ID, decodeDataUri, safeHttpsUrl, summaryNumber } from './erc8004'

describe('erc8004 helpers', () => {
  it('validates agent ids', () => {
    expect(AGENT_ID.test('245')).toBe(true)
    expect(AGENT_ID.test('0')).toBe(true)
    expect(AGENT_ID.test('007')).toBe(false)
    expect(AGENT_ID.test('1e3')).toBe(false)
    expect(AGENT_ID.test('-1')).toBe(false)
  })
  it('scales the summary by its decimals', () => {
    expect(summaryNumber(9550n, 2)).toBe(95.5)
    expect(summaryNumber(-5n, 0)).toBe(-5)
  })
  it('decodes inline json agent cards and rejects the rest', () => {
    const card = {
      name: 'A',
      description: 'd',
      services: [{ name: 'x', endpoint: 'https://a' }, { bad: 1 }],
    }
    const b64 = `data:application/json;base64,${btoa(JSON.stringify(card))}`
    expect(decodeDataUri(b64)).toEqual({
      name: 'A',
      description: 'd',
      services: [{ name: 'x', endpoint: 'https://a' }],
    })
    expect(
      decodeDataUri(
        `data:application/json,${encodeURIComponent(JSON.stringify(card))}`,
      )?.name,
    ).toBe('A')
    expect(decodeDataUri('https://x/y.json')).toBeNull()
    expect(decodeDataUri('data:application/json;base64,%%%')).toBeNull()
  })
  it('links only https urls', () => {
    expect(safeHttpsUrl('https://a.b/c')).toBe('https://a.b/c')
    expect(safeHttpsUrl('javascript:alert(1)')).toBeNull()
    expect(safeHttpsUrl('ipfs://x')).toBeNull()
    expect(safeHttpsUrl('http://a')).toBeNull()
  })
})
