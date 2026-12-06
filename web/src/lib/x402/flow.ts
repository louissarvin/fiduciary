import { z } from 'zod'
import {
  PaymentRefusedError,
  decodePaymentRequired,
  decodeSettlement,
  lockFromCatalog,
  paymentSignature,
  selectHandler,
  selectOffer,
} from './offer'
import { buildTransfer } from './transfer'
import type { Lock, Offer, PaymentRequired, Settlement } from './offer'
import { config } from '@/config'
import { HEDERA } from '@/lib/chains'
import { apiGetRaw } from '@/lib/api/client'
import { Ucp } from '@/lib/api/schemas'
import { exchangeRate, tokenBalance } from '@/lib/mirror/client'

export type Quote = {
  path: string
  body: unknown
  payer: string
  required: PaymentRequired
  offer: Offer
  lock: Lock
}

const url = (path: string) => new URL(path, config.apiUrl)

/** Unpaid probe: reads the 402, pins payee and caps from the catalog, picks one safe offer. */
export async function prepare(
  path: string,
  body: unknown,
  payer: string,
  signal?: AbortSignal,
): Promise<Quote> {
  const [ucp, rate, usdc] = await Promise.all([
    apiGetRaw('/.well-known/ucp', Ucp, signal),
    exchangeRate(signal),
    tokenBalance(payer, HEDERA.usdcTokenId, signal).catch(() => undefined),
  ])
  const handler = selectHandler(ucp)
  const lock = lockFromCatalog(handler.config.resources, path, [
    rate.current_rate,
    rate.next_rate,
  ])
  const res = await fetch(url(path), {
    method: 'POST',
    signal,
    headers: { ...config.apiHeaders, 'content-type': 'application/json' },
    body: JSON.stringify(body),
  })
  await res.text().catch(() => '')
  const header = res.headers.get('PAYMENT-REQUIRED')
  if (res.status !== 402 || !header)
    throw new PaymentRefusedError(
      `The API did not return a payment offer (HTTP ${res.status}).`,
    )
  const required = decodePaymentRequired(header)
  if (new URL(required.resource.url).pathname !== path)
    throw new PaymentRefusedError(
      'The payment offer is for a different resource.',
    )
  return {
    path,
    body,
    payer,
    required,
    offer: selectOffer(required.accepts, lock, payer, usdc),
    lock,
  }
}

const Envelope = z.object({
  success: z.boolean(),
  error: z.object({ code: z.string(), message: z.string() }).nullish(),
  data: z.unknown().nullish(),
})

export type PaidResult = {
  httpStatus: number
  ok: boolean
  data: unknown
  error: { code: string; message: string } | null
  settlement: Settlement | null
  /** Transaction id frozen into the signed transfer, so the payment can be looked up even if the reply is lost. */
  signedTxId: string
}

/**
 * Signs exactly one transfer and posts it once. Never retried: a lost reply is resolved on the mirror
 * by `signedTxId`, because a second attempt would sign and pay again.
 */
export async function pay(
  q: Quote,
  sign: (tx: ReturnType<typeof buildTransfer>) => Promise<string>,
  signal?: AbortSignal,
): Promise<PaidResult> {
  const tx = buildTransfer(q.payer, q.offer, q.lock)
  const signedTxId = tx.transactionId!.toString()
  const signed = await sign(tx)
  const res = await fetch(url(q.path), {
    method: 'POST',
    signal,
    headers: {
      ...config.apiHeaders,
      'content-type': 'application/json',
      'PAYMENT-SIGNATURE': paymentSignature(q.required, q.offer, signed),
    },
    body: JSON.stringify(q.body),
  })
  const settlement = decodeSettlement(
    res.headers.get('PAYMENT-RESPONSE') ??
      res.headers.get('X-PAYMENT-RESPONSE'),
  )
  const env = Envelope.safeParse(await res.json().catch(() => null))
  return {
    httpStatus: res.status,
    ok: res.ok && env.success && env.data.success,
    data: env.success ? (env.data.data ?? null) : null,
    error: env.success ? (env.data.error ?? null) : null,
    settlement,
    signedTxId,
  }
}

/** Plain-language lines for the confirmation panel: exactly what the wallet will be asked to sign. */
export function signingSummary(q: Quote) {
  const hbar = q.offer.asset === '0.0.0'
  return {
    from: q.payer,
    to: q.offer.payTo,
    amount: q.offer.amount,
    asset: hbar ? 'HBAR' : 'USDC',
    assetId: q.offer.asset,
    feePayer: q.offer.extra?.feePayer ?? '',
    memo: 'none',
    validFor: 'three minutes: approve in your wallet before then',
  }
}
