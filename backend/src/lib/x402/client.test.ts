import { afterEach, describe, expect, test } from 'bun:test';
import { Client, PrivateKey } from '@hiero-ledger/sdk';
import { encodePaymentRequiredHeader, encodePaymentResponseHeader } from '@x402/core/http';
import { NETWORK, USDC_TOKEN_ID } from '../../config/main-config.ts';
import type { Operator } from '../hedera/operators.ts';
import { HBAR_ASSET, paidFetch, payable, pinProblem, type Offer, type PaidPin } from './client.ts';

const PAYEE = '0.0.10398276';
const ME = '0.0.1001';
const FACILITATOR = '0.0.7162784';
const pin: PaidPin = { payTo: PAYEE, assets: [HBAR_ASSET, USDC_TOKEN_ID], capCents: 5n };
const caps = { [HBAR_ASSET]: 50_000_000n, [USDC_TOKEN_ID]: 50_000n };
const offer = (o: Partial<Offer> = {}): Offer => ({ scheme: 'exact', network: NETWORK, asset: HBAR_ASSET, amount: '11371390', payTo: PAYEE, extra: { feePayer: FACILITATOR }, ...o });

describe('pinProblem', () => {
  test('pinned payee, allowed asset, under the cap is payable', () => {
    expect(pinProblem(offer(), pin, caps, ME)).toBeNull();
    expect(pinProblem(offer({ asset: USDC_TOKEN_ID, amount: '5000' }), pin, caps, ME)).toBeNull();
  });
  test('any other payee is refused', () => {
    expect(pinProblem(offer({ payTo: '0.0.666' }), pin, caps, ME)).toContain('not the pinned');
  });
  test('price over the cap is refused, at the cap is allowed', () => {
    expect(pinProblem(offer({ amount: '50000001' }), pin, caps, ME)).toContain('over the');
    expect(pinProblem(offer({ amount: '50000000' }), pin, caps, ME)).toBeNull();
    expect(pinProblem(offer({ asset: USDC_TOKEN_ID, amount: '50001' }), pin, caps, ME)).toContain('over the');
  });
  test('unlisted asset, other network, other scheme, non-integer amount, executor transfer are refused', () => {
    expect(pinProblem(offer({ asset: '0.0.12345' }), pin, caps, ME)).toContain('not allowed');
    expect(pinProblem(offer({ asset: USDC_TOKEN_ID }), { ...pin, assets: [HBAR_ASSET] }, { [HBAR_ASSET]: 1n }, ME)).toContain('not allowed');
    expect(pinProblem(offer({ network: 'hedera:mainnet' }), pin, caps, ME)).toContain('unsupported');
    expect(pinProblem(offer({ scheme: 'upto' }), pin, caps, ME)).toContain('unsupported');
    expect(pinProblem(offer({ amount: '1e9' }), pin, caps, ME)).toContain('over the');
    expect(pinProblem(offer({ extra: { feePayer: FACILITATOR, assetTransferMethod: 'transferExecutor' } }), pin, caps, ME)).toContain('transfer method');
  });
  test('feePayer must be a known facilitator and never our own account', () => {
    expect(pinProblem(offer({ extra: { feePayer: ME } }), pin, caps, ME)).toBe('feePayer is our own account');
    expect(pinProblem(offer({ extra: { feePayer: FACILITATOR } }), pin, caps, FACILITATOR)).toBe('feePayer is our own account');
    expect(pinProblem(offer({ extra: { feePayer: '0.0.666' } }), pin, caps, ME)).toContain('not a known facilitator');
    expect(pinProblem(offer({ extra: {} }), pin, caps, ME)).toContain('not a known facilitator');
    expect(pinProblem(offer({ extra: undefined }), pin, caps, ME)).toContain('not a known facilitator');
    for (const f of ['0.0.9185802', '0.0.7162784', '0.0.9839454']) expect(pinProblem(offer({ extra: { feePayer: f } }), pin, caps, ME)).toBeNull();
  });
});

describe('payable', () => {
  test('keeps only pinned offers, preferred asset first', () => {
    const list = [offer({ asset: USDC_TOKEN_ID, amount: '5000' }), offer({ payTo: '0.0.1' }), offer()];
    expect(payable(list, pin, caps, ME).map((o) => o.asset)).toEqual([HBAR_ASSET, USDC_TOKEN_ID]);
  });
});

describe('paidFetch', () => {
  const realFetch = globalThis.fetch;
  afterEach(() => {
    globalThis.fetch = realFetch;
  });
  const key = PrivateKey.generateECDSA();
  const payer: Operator = { id: ME, key, evm: `0x${key.publicKey.toEvmAddress()}`, client: undefined as unknown as Client };
  const usdcOnly: PaidPin = { payTo: PAYEE, assets: [USDC_TOKEN_ID], capCents: 1n };

  /** Seller that answers 402 with `accepts`, and `paid` (if given) to a signed retry; counts attempts. */
  const seller = (accepts: Offer[], paid?: () => Response) => {
    const seen = { calls: 0, signed: 0 };
    globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      seen.calls++;
      const h = new Headers(input instanceof Request ? input.headers : init?.headers);
      if (h.has('payment-signature') || h.has('x-payment')) {
        seen.signed++;
        if (paid) return paid();
      }
      const pr = { x402Version: 2, resource: { url: 'https://seller.test/check' }, accepts: accepts.map((a) => ({ ...a, maxTimeoutSeconds: 60 })) };
      return new Response('{}', { status: 402, headers: { 'payment-required': encodePaymentRequiredHeader(pr as never) } });
    }) as typeof fetch;
    return seen;
  };

  test('never signs for a payee other than the pinned one', async () => {
    const seen = seller([offer({ asset: USDC_TOKEN_ID, amount: '5000', payTo: '0.0.666' })]);
    const r = await paidFetch('https://seller.test/check', { method: 'POST', body: '{}' }, payer, usdcOnly);
    expect(seen.signed).toBe(0);
    expect(r.paid).toBeNull();
    expect(r.reason).toContain('not the pinned');
  });

  test('never signs above the cap', async () => {
    const seen = seller([offer({ asset: USDC_TOKEN_ID, amount: '10001' })]);
    const r = await paidFetch('https://seller.test/check', { method: 'POST', body: '{}' }, payer, usdcOnly);
    expect(seen.signed).toBe(0);
    expect(r.paid).toBeNull();
    expect(r.reason).toContain('over the');
  });

  test('never signs when the seller names us as fee payer', async () => {
    const seen = seller([offer({ asset: USDC_TOKEN_ID, amount: '5000', extra: { feePayer: ME } })]);
    const r = await paidFetch('https://seller.test/check', { method: 'POST', body: '{}' }, payer, usdcOnly);
    expect(seen.signed).toBe(0);
    expect(r.reason).toBe('feePayer is our own account');
  });

  const settled = (s: Record<string, unknown>) => () =>
    new Response('{"ok":true}', { status: 200, headers: { 'payment-response': encodePaymentResponseHeader({ success: true, network: NETWORK, ...s } as never) } });

  test('books the amount we signed, not the seller-reported one', async () => {
    const seen = seller([offer({ asset: USDC_TOKEN_ID, amount: '5000' })], settled({ transaction: '0.0.7162784@1796448539.842175202', amount: '999999999' }));
    const r = await paidFetch('https://seller.test/check', { method: 'POST', body: '{}' }, payer, usdcOnly);
    expect(seen.signed).toBe(1);
    expect(r.paid).toEqual({ asset: USDC_TOKEN_ID, amount: '5000', payTo: PAYEE, settleTxId: '0.0.7162784-1796448539-842175202' });
  });

  test('a non-numeric reported amount or unreadable tx id never throws or books', async () => {
    seller([offer({ asset: USDC_TOKEN_ID, amount: '5000' })], settled({ transaction: '<x>', amount: { evil: 1 } }));
    const r = await paidFetch('https://seller.test/check', { method: 'POST', body: '{}' }, payer, usdcOnly);
    expect(r.paid).toBeNull();
    expect(r.settleTxId).toBeNull();
    expect(r.reason).toBe('settled with an unreadable transaction id');
  });

  test('refuses plain http before any request', async () => {
    const seen = seller([]);
    const r = await paidFetch('http://seller.test/check', {}, payer, usdcOnly);
    expect(seen.calls).toBe(0);
    expect(r.reason).toBe('https only');
  });
});
