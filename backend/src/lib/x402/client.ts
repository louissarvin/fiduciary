import { x402Client } from '@x402/core/client';
import { decodePaymentRequiredHeader, decodePaymentResponseHeader } from '@x402/core/http';
import { wrapFetchWithPayment } from '@x402/fetch';
import { createClientHederaSigner } from '@x402/hedera';
import { ExactHederaScheme } from '@x402/hedera/exact/client';
import { FACILITATOR_PAYERS, NETWORK, USDC_TOKEN_ID } from '../../config/main-config.ts';
import { auditTrail } from '../hedera/auditTrail.ts';
import type { Operator } from '../hedera/operators.ts';
import { toMirrorTxId } from '../hedera/ids.ts';
import { tinybarForCents } from '../pricing.ts';

export const HBAR_ASSET = '0.0.0';
const MAX_BODY = 64 * 1024;

/** What a seller may charge us: one payee, listed assets in preference order, a USD cap. */
export type PaidPin = { payTo: string; assets: readonly string[]; capCents: bigint };
export type Offer = { scheme: string; network: string; asset: string; amount: string; payTo: string; extra?: Record<string, unknown> };
type Caps = Record<string, bigint>;

/** Atomic cap per asset: tinybar at the current rate for HBAR, micro-USD for USDC (6 decimals). */
export async function atomicCaps(pin: PaidPin): Promise<Caps> {
  const caps: Caps = {};
  for (const a of pin.assets) {
    if (a === HBAR_ASSET) caps[a] = await tinybarForCents(pin.capCents);
    else if (a === USDC_TOKEN_ID) caps[a] = pin.capCents * 10_000n;
  }
  return caps;
}

/** Why an offer breaks the pin, or null when it is payable. `payer` is the account we sign with. */
export function pinProblem(o: Offer, pin: PaidPin, caps: Caps, payer: string): string | null {
  if (o.network !== NETWORK || o.scheme !== 'exact') return `unsupported ${o.scheme} on ${o.network}`;
  if (o.payTo !== pin.payTo) return `payTo ${o.payTo} is not the pinned ${pin.payTo}`;
  // The signer builds the transaction id from extra.feePayer: a seller-picked payer could bill us the network fee.
  const feePayer = o.extra?.feePayer;
  if (feePayer === payer) return 'feePayer is our own account';
  if (typeof feePayer !== 'string' || !FACILITATOR_PAYERS.has(feePayer)) return `feePayer ${String(feePayer).slice(0, 40)} is not a known facilitator`;
  const cap = caps[o.asset];
  if (cap === undefined) return `asset ${o.asset} not allowed`;
  const method = o.extra?.assetTransferMethod;
  if (method !== undefined && method !== null && method !== 'cryptoTransfer') return `transfer method ${String(method)}`;
  if (!/^\d+$/.test(o.amount) || BigInt(o.amount) > cap) return `price ${o.amount} of ${o.asset} over the ${cap} cap`;
  return null;
}

/** Payable offers, best asset first (the x402 selector takes the first). */
export const payable = <T extends Offer>(offers: T[], pin: PaidPin, caps: Caps, payer: string) =>
  offers.filter((o) => pinProblem(o, pin, caps, payer) === null).sort((a, b) => pin.assets.indexOf(a.asset) - pin.assets.indexOf(b.asset));

export type PaidResult = {
  httpStatus: number | null;
  body: unknown;
  offers: Offer[];
  /** Set only when this call signed and settled a payment. */
  paid: { asset: string; amount: string; payTo: string; settleTxId: string } | null;
  /** Settlement behind the answer, including an idempotent replay of an earlier paid call. */
  settleTxId: string | null;
  replayed: boolean;
  reason: string | null;
};

/**
 * One x402 call paid by `payer`, only to `pin.payTo`, only up to `pin.capCents`. https only, no redirects.
 * Never throws: failures come back in `reason`. The caller books `paid`.
 */
export async function paidFetch(url: string, init: RequestInit, payer: Operator, pin: PaidPin, timeoutMs = 30_000): Promise<PaidResult> {
  const out: PaidResult = { httpStatus: null, body: null, offers: [], paid: null, settleTxId: null, replayed: false, reason: null };
  try {
    if (new URL(url).protocol !== 'https:') throw new Error('https only');
    const caps = await atomicCaps(pin);
    let chosen: Offer | undefined;
    const client = new x402Client((_v, reqs) => (chosen = reqs[0]!))
      .register(NETWORK, new ExactHederaScheme(createClientHederaSigner(payer.id, payer.key)))
      .setSpendControls({
        maxAmountPerPayment: `$${(Number(pin.capCents) / 100).toFixed(2)}`,
        allowedAssets: Object.entries(caps).map(([asset, cap]) => ({ network: NETWORK, asset, maxAmountPerPayment: cap.toString() })),
      })
      .registerPolicy((_v, reqs) => payable(reqs, pin, caps, payer.id));
    const signal = AbortSignal.timeout(timeoutMs);
    const base = (async (input: string | URL | Request, i?: RequestInit) => {
      const r = await fetch(input, { ...i, redirect: 'error', signal });
      const h = r.headers.get('payment-required');
      if (r.status === 402 && h && !out.offers.length) {
        try {
          out.offers = decodePaymentRequiredHeader(h).accepts.slice(0, 5).map((a) => ({ scheme: a.scheme, network: a.network, asset: a.asset, amount: a.amount, payTo: a.payTo, extra: a.extra }));
        } catch {
          // body-only 402: the x402 client still parses it
        }
      }
      return r;
    }) as typeof fetch;
    let res: Response;
    try {
      res = await wrapFetchWithPayment(base, client)(url, init);
    } catch (e) {
      const problems = out.offers.map((o) => pinProblem(o, pin, caps, payer.id)).filter(Boolean);
      out.reason = (problems.length === out.offers.length && problems.length ? problems.join('; ') : (e as Error).message).slice(0, 300);
      return out;
    }
    out.httpStatus = res.status;
    out.replayed = res.headers.get('idempotent-replayed') === 'true';
    const text = (await res.text()).slice(0, MAX_BODY);
    try {
      out.body = JSON.parse(text);
    } catch {
      out.body = text.slice(0, 300);
    }
    const settle = res.headers.get('payment-response') ?? res.headers.get('x-payment-response');
    if (settle) {
      const s = decodePaymentResponseHeader(settle);
      if (s.success) {
        out.settleTxId = typeof s.transaction === 'string' ? toMirrorTxId(s.transaction) : null;
        if (chosen && !out.replayed) {
          // Book what we signed; the settle header is seller-reported.
          if (s.amount !== undefined && s.amount !== chosen.amount) {
            auditTrail.log.warn({ url, signed: chosen.amount, reported: String(s.amount).slice(0, 40) }, 'x402 settle amount differs from the signed amount');
          }
          if (out.settleTxId) out.paid = { asset: chosen.asset, amount: chosen.amount, payTo: chosen.payTo, settleTxId: out.settleTxId };
          else {
            out.reason = 'settled with an unreadable transaction id';
            auditTrail.log.error({ url, signed: chosen.amount, asset: chosen.asset }, 'x402 paid but settle tx id unreadable; cost not booked');
          }
        }
      } else out.reason = `settlement failed: ${String(s.errorReason ?? 'unknown').slice(0, 120)}`;
    } else if (res.status === 402) out.reason = 'seller still asks for payment';
    else if (res.status >= 400) out.reason = `http ${res.status}`;
    return out;
  } catch (e) {
    out.reason = (e as Error).message.slice(0, 300);
    return out;
  }
}
