import type { PrivateKey } from '@hiero-ledger/sdk';
import { decodePaymentResponseHeader, wrapFetchWithPayment, x402Client, x402HTTPClient } from '@x402/fetch';
import { createClientHederaSigner } from '@x402/hedera';
import { ExactHederaScheme } from '@x402/hedera/exact/client';
import { HBAR, NETWORK } from './config.ts';

/**
 * x402 buyer locked to one payee and an HBAR price cap. Our test accounts hold no USDC,
 * so the policy keeps only the HBAR accept. One client per seller; calls must be serialized.
 */
export function hbarBuyer(accountId: string, key: PrivateKey, lock: { payTo: string; maxTinybar: bigint }) {
  const client = new x402Client()
    .register(NETWORK, new ExactHederaScheme(createClientHederaSigner(accountId, key, { network: NETWORK })))
    .setSpendControls({ allowedAssets: [{ network: NETWORK, asset: HBAR, maxAmountPerPayment: lock.maxTinybar.toString() }] })
    .registerPolicy((_v, reqs) =>
      reqs.filter((r) => r.network === NETWORK && r.scheme === 'exact' && r.payTo === lock.payTo && r.asset === HBAR && BigInt(r.amount) <= lock.maxTinybar),
    );
  const pay = wrapFetchWithPayment(fetch, new x402HTTPClient(client));

  /** POSTs JSON; returns status, body and the decoded settlement (null if nothing settled). */
  return async function post(url: string, body: unknown) {
    const res = await pay(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
    const header = res.headers.get('PAYMENT-RESPONSE') ?? res.headers.get('X-PAYMENT-RESPONSE');
    const settlement = header ? decodePaymentResponseHeader(header) : null;
    const text = await res.text();
    let json: unknown = text;
    try {
      json = JSON.parse(text);
    } catch {
      // non-JSON body stays as text
    }
    return { status: res.status, body: json, settlement };
  };
}
