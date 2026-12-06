import { z } from 'zod'
import type { CatalogResource, Ucp } from '@/lib/api/schemas'
import { HEDERA, HEDERA_ID } from '@/lib/chains'

const Atomic = z.string().regex(/^\d{1,30}$/)

const Requirement = z.object({
  scheme: z.string(),
  network: z.string(),
  amount: Atomic,
  asset: z.string(),
  payTo: z.string(),
  maxTimeoutSeconds: z.number().optional(),
  extra: z
    .object({
      feePayer: z.string().optional(),
      paymentFlow: z.string().optional(),
    })
    .passthrough()
    .optional(),
})
export type Offer = z.infer<typeof Requirement>

const PaymentRequired = z.object({
  x402Version: z.literal(2),
  error: z.string().optional(),
  resource: z.object({ url: z.string() }).passthrough(),
  accepts: z.array(Requirement).min(1).max(8),
  extensions: z.record(z.string(), z.unknown()).optional(),
})
export type PaymentRequired = z.infer<typeof PaymentRequired>

const Settlement = z.object({
  success: z.boolean(),
  transaction: z.string().optional(),
  network: z.string().optional(),
  payer: z.string().optional(),
  errorReason: z.string().optional(),
})
export type Settlement = z.infer<typeof Settlement>

export class PaymentRefusedError extends Error {}

const b64decode = (s: string) => {
  const bin = atob(s)
  return new TextDecoder().decode(Uint8Array.from(bin, (c) => c.charCodeAt(0)))
}
const b64encode = (s: string) =>
  btoa(String.fromCharCode(...new TextEncoder().encode(s)))

export function decodePaymentRequired(header: string): PaymentRequired {
  try {
    return PaymentRequired.parse(JSON.parse(b64decode(header)))
  } catch {
    throw new PaymentRefusedError('The 402 payment offer was unreadable.')
  }
}

export function decodeSettlement(header: string | null): Settlement | null {
  if (!header) return null
  try {
    return Settlement.parse(JSON.parse(b64decode(header)))
  } catch {
    return null
  }
}

/** The Hedera testnet x402 handler by id, whatever its host-derived key. Fails closed when absent. */
export function selectHandler(ucp: Ucp) {
  const h = Object.values(ucp.ucp.payment_handlers)
    .flat()
    .find((x) => x.id === 'x402_hedera_testnet')
  if (!h)
    throw new PaymentRefusedError(
      'The catalog has no Hedera testnet x402 handler. Nothing was signed.',
    )
  return h
}

export type Lock = {
  payTo: string
  maxUsdcAtomic: bigint
  maxTinybar: bigint
}

const pathOf = (url: string) => {
  try {
    return decodeURIComponent(new URL(url).pathname)
  } catch {
    return null
  }
}

/** USD decimal string ("0.25") to USDC atomic units (6 dp). */
export function usdToAtomic(usd: string): bigint {
  const m = /^(\d{1,6})(?:\.(\d{1,6}))?$/.exec(usd)
  if (!m)
    throw new PaymentRefusedError('The catalog price is not a USD amount.')
  return BigInt(m[1]) * 1_000_000n + BigInt((m.at(2) ?? '').padEnd(6, '0'))
}

const ceilDiv = (a: bigint, b: bigint) => (a + b - 1n) / b

export type Rate = {
  cent_equivalent: number
  hbar_equivalent: number
}

/** Tinybar cap for a USD cap: the costlier of the current and next network rate, plus slippage. */
export function tinybarCap(
  usdAtomic: bigint,
  rates: ReadonlyArray<Rate | undefined>,
  slippageBps: number,
): bigint {
  let max = 0n
  for (const r of rates) {
    if (!r || r.cent_equivalent <= 0 || r.hbar_equivalent <= 0) continue
    // usd = atomic/1e6; cents = usd*100; tinybar = cents * hbar/cent * 1e8
    const t = ceilDiv(
      usdAtomic * BigInt(r.hbar_equivalent) * 100_000_000n,
      BigInt(r.cent_equivalent) * 10_000n,
    )
    if (t > max) max = t
  }
  if (max === 0n)
    throw new PaymentRefusedError('The HBAR exchange rate is unavailable.')
  return ceilDiv(max * BigInt(10_000 + slippageBps), 10_000n)
}

/**
 * Pins payee and caps from the backend catalog (UCP paidCatalog). The route is matched by path,
 * so a case claim route is matched against the "{caseId}" template.
 */
export function lockFromCatalog(
  catalog: ReadonlyArray<CatalogResource>,
  path: string,
  rates: ReadonlyArray<Rate | undefined>,
  slippageBps = 500,
): Lock {
  const hit = catalog.find((r) => {
    if (r.method !== 'POST') return false
    const p = pathOf(r.url)
    if (!p) return false
    if (!p.includes('{')) return p === path
    const re = new RegExp(
      `^${p
        .split(/\{[a-zA-Z]+\}/)
        .map((x) => x.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'))
        .join('[A-Za-z0-9_-]{1,64}')}$`,
    )
    return re.test(path)
  })
  if (!hit || !HEDERA_ID.test(hit.payTo))
    throw new PaymentRefusedError(`The catalog has no payee for ${path}.`)
  const usd = usdToAtomic(hit.priceUsd)
  return {
    payTo: hit.payTo,
    maxUsdcAtomic: usd,
    maxTinybar: tinybarCap(usd, rates, slippageBps),
  }
}

/** Why an offer is unusable, or null. The payer is the connected account. */
export function refusal(o: Offer, lock: Lock, payer: string): string | null {
  if (o.network !== HEDERA.network || o.scheme !== 'exact')
    return 'wrong network or scheme'
  if (o.payTo !== lock.payTo)
    return `payee ${o.payTo} is not the pinned ${lock.payTo}`
  const flow = o.extra?.paymentFlow
  if (flow != null && flow !== 'authorization')
    return 'unsupported payment flow'
  const amount = BigInt(o.amount)
  if (amount <= 0n) return 'amount must be positive'
  const fee = o.extra?.feePayer
  // The fee payer owns the transaction id; it must be the facilitator, never the buyer.
  if (typeof fee !== 'string' || !HEDERA_ID.test(fee) || fee === payer)
    return 'fee payer must be a facilitator account'
  if (o.asset === HEDERA.usdcTokenId)
    return amount <= lock.maxUsdcAtomic ? null : 'USDC price above the cap'
  if (o.asset === HEDERA.hbarAsset)
    return amount <= lock.maxTinybar ? null : 'HBAR price above the cap'
  return 'unsupported asset'
}

/** First acceptable offer, USDC before HBAR. */
export function selectOffer(
  offers: ReadonlyArray<Offer>,
  lock: Lock,
  payer: string,
  /** Payer's USDC balance; USDC is preferred only when it covers the price. Unknown keeps USDC first. */
  usdcBalance?: bigint,
): Offer {
  const ok = offers.filter((o) => refusal(o, lock, payer) === null)
  const usdc = ok.find(
    (o) =>
      o.asset === HEDERA.usdcTokenId &&
      (usdcBalance === undefined || usdcBalance >= BigInt(o.amount)),
  )
  const pick = usdc ?? ok.find((o) => o.asset === HEDERA.hbarAsset)
  if (!pick) {
    const why = offers.map((o) => refusal(o, lock, payer)).filter(Boolean)[0]
    throw new PaymentRefusedError(
      `No payment offer is safe to sign (${why ?? 'none offered'}). Nothing was signed.`,
    )
  }
  return pick
}

/** The PAYMENT-SIGNATURE header value for one signed transfer. */
export function paymentSignature(
  required: PaymentRequired,
  offer: Offer,
  transactionBase64: string,
): string {
  return b64encode(
    JSON.stringify({
      x402Version: 2,
      payload: { transaction: transactionBase64 },
      extensions: required.extensions,
      resource: required.resource,
      accepted: offer,
    }),
  )
}
