import { describe, expect, it } from 'vitest'
import {
  PaymentRefusedError,
  decodePaymentRequired,
  decodeSettlement,
  lockFromCatalog,
  paymentSignature,
  refusal,
  selectHandler,
  selectOffer,
  tinybarCap,
  usdToAtomic,
} from './offer'
import type { Lock, Offer } from './offer'

const USDC = '0.0.429274'
const PAYER = '0.0.1111'
const FEE = '0.0.7162784'
const lock: Lock = {
  payTo: '0.0.10349659',
  maxUsdcAtomic: 50_000n,
  maxTinybar: 120_000_000n,
}
const offer = (o: Partial<Offer> = {}): Offer => ({
  scheme: 'exact',
  network: 'hedera:testnet',
  amount: '50000',
  asset: USDC,
  payTo: lock.payTo,
  extra: { feePayer: FEE },
  ...o,
})

const enc = (v: unknown) => btoa(JSON.stringify(v))
// Captured from POST /premortem on the live backend.
const LIVE =
  'eyJ4NDAyVmVyc2lvbiI6MiwiZXJyb3IiOiJQYXltZW50IHJlcXVpcmVkIiwicmVzb3VyY2UiOnsidXJsIjoiaHR0cDovL2xvY2FsaG9zdDozNzAwL3ByZW1vcnRlbSJ9LCJhY2NlcHRzIjpbeyJzY2hlbWUiOiJleGFjdCIsIm5ldHdvcmsiOiJoZWRlcmE6dGVzdG5ldCIsImFtb3VudCI6IjUwMDAwIiwiYXNzZXQiOiIwLjAuNDI5Mjc0IiwicGF5VG8iOiIwLjAuMTAzNDk2NTkiLCJtYXhUaW1lb3V0U2Vjb25kcyI6MTIwLCJleHRyYSI6eyJmZWVQYXllciI6IjAuMC43MTYyNzg0In19XX0='

describe('decodePaymentRequired', () => {
  it('reads a live 402 header', () => {
    const r = decodePaymentRequired(LIVE)
    expect(r.accepts[0]).toMatchObject({
      amount: '50000',
      asset: USDC,
      payTo: '0.0.10349659',
    })
  })
  it('rejects junk and wrong versions', () => {
    expect(() => decodePaymentRequired('%%%')).toThrow(PaymentRefusedError)
    expect(() =>
      decodePaymentRequired(enc({ x402Version: 1, accepts: [] })),
    ).toThrow(PaymentRefusedError)
  })
  it('rejects a non-numeric amount', () => {
    const bad = {
      x402Version: 2,
      resource: { url: 'http://x/a' },
      accepts: [offer({ amount: '-5' })],
    }
    expect(() => decodePaymentRequired(enc(bad))).toThrow(PaymentRefusedError)
  })
})

describe('refusal', () => {
  it('accepts a matching offer', () =>
    expect(refusal(offer(), lock, PAYER)).toBeNull())
  it('pins the payee', () =>
    expect(refusal(offer({ payTo: '0.0.9' }), lock, PAYER)).toMatch(/pinned/))
  it('caps USDC and HBAR', () => {
    expect(refusal(offer({ amount: '50001' }), lock, PAYER)).toMatch(/cap/)
    expect(
      refusal(offer({ asset: '0.0.0', amount: '120000001' }), lock, PAYER),
    ).toMatch(/cap/)
    expect(
      refusal(offer({ asset: '0.0.0', amount: '120000000' }), lock, PAYER),
    ).toBeNull()
  })
  it('rejects a fee payer equal to the buyer or malformed', () => {
    expect(refusal(offer({ extra: { feePayer: PAYER } }), lock, PAYER)).toMatch(
      /fee payer/,
    )
    expect(
      refusal(offer({ extra: { feePayer: '0xabc' } }), lock, PAYER),
    ).toMatch(/fee payer/)
    expect(refusal(offer({ extra: {} }), lock, PAYER)).toMatch(/fee payer/)
  })
  it('rejects other networks, schemes, assets, flows and zero amounts', () => {
    expect(
      refusal(offer({ network: 'hedera:mainnet' }), lock, PAYER),
    ).toBeTruthy()
    expect(refusal(offer({ scheme: 'upto' }), lock, PAYER)).toBeTruthy()
    expect(refusal(offer({ asset: '0.0.123' }), lock, PAYER)).toMatch(/asset/)
    expect(
      refusal(
        offer({ extra: { feePayer: FEE, paymentFlow: 'upfront' } }),
        lock,
        PAYER,
      ),
    ).toMatch(/flow/)
    expect(refusal(offer({ amount: '0' }), lock, PAYER)).toMatch(/positive/)
  })
})

describe('selectOffer', () => {
  it('prefers USDC and skips unsafe offers', () => {
    const hbar = offer({ asset: '0.0.0', amount: '100000000' })
    expect(selectOffer([hbar, offer()], lock, PAYER).asset).toBe(USDC)
    expect(
      selectOffer([offer({ payTo: '0.0.9' }), hbar], lock, PAYER).asset,
    ).toBe('0.0.0')
  })
  it('falls back to HBAR when the payer cannot cover the USDC price', () => {
    const hbar = offer({ asset: '0.0.0', amount: '100000000' })
    const usdc = offer()
    expect(selectOffer([usdc, hbar], lock, PAYER, 0n).asset).toBe('0.0.0')
    expect(
      selectOffer([usdc, hbar], lock, PAYER, BigInt(usdc.amount)).asset,
    ).toBe(USDC)
  })
  it('throws when nothing is safe', () => {
    expect(() => selectOffer([offer({ payTo: '0.0.9' })], lock, PAYER)).toThrow(
      /Nothing was signed/,
    )
  })
})

describe('lockFromCatalog', () => {
  const cat = [
    {
      name: 'a',
      method: 'POST',
      url: 'https://h/audit',
      priceUsd: '1.00',
      payTo: '0.0.1',
    },
    {
      name: 'c',
      method: 'POST',
      url: 'https://h/chapter/cases/{caseId}/claims',
      priceUsd: '0.02',
      payTo: '0.0.2',
    },
  ]
  const rate = { cent_equivalent: 12, hbar_equivalent: 30000 }
  it('matches fixed and templated routes', () => {
    expect(lockFromCatalog(cat, '/audit', [rate]).payTo).toBe('0.0.1')
    const c = lockFromCatalog(cat, '/chapter/cases/cmx123abc/claims', [rate])
    expect(c.payTo).toBe('0.0.2')
    expect(c.maxUsdcAtomic).toBe(20_000n)
  })
  it('refuses an unknown route or a traversal id', () => {
    expect(() => lockFromCatalog(cat, '/nope', [rate])).toThrow(
      PaymentRefusedError,
    )
    expect(() =>
      lockFromCatalog(cat, '/chapter/cases/../audit/claims', [rate]),
    ).toThrow(PaymentRefusedError)
  })
})

describe('amounts', () => {
  it('converts USD to atomic', () => {
    expect(usdToAtomic('0.25')).toBe(250_000n)
    expect(usdToAtomic('1.00')).toBe(1_000_000n)
    expect(() => usdToAtomic('abc')).toThrow()
  })
  it('caps tinybar by the costlier rate plus slippage', () => {
    // $1 at 12 cents... 30000 hbar per 12 cents => 1 USD = 100 cents = 250000 hbar
    const cheap = { cent_equivalent: 12, hbar_equivalent: 30000 }
    const dear = { cent_equivalent: 12, hbar_equivalent: 36000 }
    const t = tinybarCap(1_000_000n, [cheap, dear], 500)
    expect(t).toBe((300_000n * 100_000_000n * 105n) / 100n)
    expect(() => tinybarCap(1n, [undefined], 0)).toThrow(PaymentRefusedError)
  })
})

describe('settlement and signature header', () => {
  it('decodes a settlement and tolerates junk', () => {
    expect(
      decodeSettlement(enc({ success: true, transaction: '0.0.1@1.2' }))
        ?.success,
    ).toBe(true)
    expect(decodeSettlement('not base64 json')).toBeNull()
    expect(decodeSettlement(null)).toBeNull()
  })
  it('echoes the accepted offer and resource', () => {
    const required = decodePaymentRequired(LIVE)
    const h = JSON.parse(
      atob(paymentSignature(required, required.accepts[0], 'AAA')),
    )
    expect(h).toMatchObject({
      x402Version: 2,
      payload: { transaction: 'AAA' },
      accepted: required.accepts[0],
    })
  })
})

describe('selectHandler', () => {
  const entry = (id: string) => ({
    id,
    config: { network: 'hedera:testnet', facilitator: null, resources: [] },
  })
  const ucp = (handlers: Record<string, Array<ReturnType<typeof entry>>>) => ({
    ucp: { payment_handlers: handlers },
  })
  it('finds the handler under the old and a host-derived key', () => {
    expect(
      selectHandler(ucp({ 'org.x402.exact': [entry('x402_hedera_testnet')] }))
        .id,
    ).toBe('x402_hedera_testnet')
    expect(
      selectHandler(
        ucp({
          'dev.fiduciary.x402': [entry('other'), entry('x402_hedera_testnet')],
        }),
      ).id,
    ).toBe('x402_hedera_testnet')
  })
  it('fails closed when missing', () => {
    expect(() =>
      selectHandler(ucp({ 'org.x402.exact': [entry('x402_base')] })),
    ).toThrow(PaymentRefusedError)
    expect(() => selectHandler(ucp({}))).toThrow(/Nothing was signed/)
  })
})
