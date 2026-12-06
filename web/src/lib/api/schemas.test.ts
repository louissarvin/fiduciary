import { describe, expect, it } from 'vitest'
import { AgentApi, Auction, Opinion, Readiness, Ucp } from './schemas'
import { priceSeries } from './series'

const pt = (block: string, price: string) => ({
  block,
  priceUsdcPerShare: price,
  raisedUsdc: '1.000000',
  at: '2026-12-05T00:00:00Z',
})

describe('Auction history', () => {
  const base = { caseId: 'c', phase: 'BIDDING', bids: 2 }
  it('parses history and tolerates its absence', () => {
    expect(
      Auction.parse({ ...base, history: [pt('1', '0.5')] }).history,
    ).toHaveLength(1)
    expect(Auction.parse(base).history).toBeUndefined()
    expect(
      Auction.safeParse({ ...base, history: [{ block: 1 }] }).success,
    ).toBe(false)
  })
  it('builds a series from history then appends only a new latest', () => {
    const h = [pt('1', '0.5'), pt('2', '0.6')]
    expect(
      priceSeries({ history: h, latest: { ...pt('2', '0.6') } }),
    ).toHaveLength(2)
    expect(
      priceSeries({ history: h, latest: { ...pt('3', '0.7') } }).at(-1),
    ).toEqual({ block: '3', price: 0.7 })
    expect(priceSeries({ history: [pt('1', 'x')], latest: null })).toEqual([])
    expect(priceSeries({})).toEqual([])
  })
})

describe('AgentApi', () => {
  const ok = {
    agentId: '245',
    registry: 'eip155:296:0x8004',
    owner: { evm: '0xabc', account: '0.0.1' },
    agentWallet: null,
    agentUri: null,
    registrationSource: 'data-uri',
    registration: {
      name: 'F',
      description: null,
      services: [{ name: 'a', endpoint: 'https://x', version: null }],
      x402Support: true,
      active: true,
    },
    reputation: {
      client: '0x1',
      count: '2',
      summaryValue: '98',
      summaryValueDecimals: 0,
      average: '49',
    },
  }
  it('parses the endpoint shape', () => {
    expect(AgentApi.parse(ok).reputation?.average).toBe('49')
    expect(
      AgentApi.parse({ ...ok, reputation: null, registration: null })
        .registration,
    ).toBeNull()
  })
  it('rejects a missing owner', () => {
    expect(AgentApi.safeParse({ ...ok, owner: undefined }).success).toBe(false)
  })
})

describe('Readiness auction config', () => {
  it('parses the live shape', () => {
    const r = Readiness.parse({
      status: 'ready',
      degraded: [],
      checks: [{ name: 'db', ok: true }],
      auction: {
        ok: true,
        chain: 'sepolia',
        chainId: 11155111,
        currency: { address: '0x1', kind: 'USD_STABLE' },
        validationHook: '0x2',
        minBidMicro: '1000000',
        durationMinutes: 60,
      },
    })
    expect(r.auction?.minBidMicro).toBe('1000000')
  })
})

describe('Opinion', () => {
  it('requires id, account and status only', () => {
    expect(
      Opinion.safeParse({ id: 'a', account: '0.0.1', status: 'done' }).success,
    ).toBe(true)
    expect(Opinion.safeParse({ id: 'a' }).success).toBe(false)
  })
})

describe('Ucp', () => {
  const h = {
    id: 'x402_hedera_testnet',
    config: {
      network: 'hedera:testnet',
      facilitator: 'https://f',
      resources: [
        {
          name: 'a',
          method: 'POST',
          url: 'https://h/audit',
          priceUsd: '1.00',
          payTo: '0.0.1',
        },
      ],
    },
  }
  it('accepts any handler key', () => {
    for (const key of ['org.x402.exact', 'dev.fiduciary.x402'])
      expect(
        Ucp.parse({ ucp: { payment_handlers: { [key]: [h] } } }).ucp
          .payment_handlers[key],
      ).toHaveLength(1)
  })
  it('rejects a handler without an id', () => {
    expect(
      Ucp.safeParse({
        ucp: { payment_handlers: { k: [{ config: h.config }] } },
      }).success,
    ).toBe(false)
  })
})
