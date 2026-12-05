// Owner-paid audit on the running backend over x402 (HBAR, payee locked to AUDITOR), so the Chapter decision can use it.
// The owner pays, not the desk, so the desk balance does not move under the tie-out.
// Usage: bun --env-file=<desk .env> scripts/e2e/owner-audit.ts <deskAccount> --payee <auditor> --payer <ownerAccount> [--agent id] [--topic 0.0.x] [--endpoint https://...]
import { PrivateKey } from '@hiero-ledger/sdk';
import { x402Client } from '@x402/core/client';
import { decodePaymentResponseHeader } from '@x402/core/http';
import { wrapFetchWithPayment } from '@x402/fetch';
import { createClientHederaSigner } from '@x402/hedera';
import { ExactHederaScheme } from '@x402/hedera/exact/client';

const NETWORK = 'hedera:testnet' as const;
const MAX_TINYBAR = 3_000_000_000n; // 30 HBAR ceiling for a $1 audit
const ACCOUNT = /^0\.0\.\d{1,10}$/;
const [desk, ...rest] = process.argv.slice(2);
const flag = (n: string) => {
  const i = rest.indexOf(`--${n}`);
  return i >= 0 ? rest[i + 1] : undefined;
};
const payee = flag('payee');
const payer = flag('payer');
if (!desk || !ACCOUNT.test(desk) || !payee || !ACCOUNT.test(payee) || !payer) throw new Error('usage: owner-audit.ts <deskAccount> --payee <auditor> --payer <ownerAccount> [--agent] [--topic] [--endpoint]');
const id = process.env.HAIKU_OWNER_ACCOUNT_ID;
const key = process.env.HAIKU_OWNER_PRIVATE_KEY;
if (!id || !key) throw new Error('HAIKU_OWNER_ACCOUNT_ID and HAIKU_OWNER_PRIVATE_KEY must come from the desk --env-file');
// The decision only counts audits paid by the debtor or its identity owner.
if (id !== payer) throw new Error(`HAIKU_OWNER is ${id} but the enrollment owner is ${payer}; that audit would not count`);
const base = (process.env.FIDUCIARY_URL ?? 'http://localhost:3700').replace(/\/$/, '');

const client = new x402Client()
  .register(NETWORK, new ExactHederaScheme(createClientHederaSigner(id, PrivateKey.fromStringECDSA(key))))
  .setSpendControls({ maxAmountPerPayment: '$1', allowedAssets: [{ network: NETWORK, asset: '0.0.0', maxAmountPerPayment: MAX_TINYBAR.toString() }] })
  .registerPolicy((_v, reqs) => reqs.filter((r) => r.payTo === payee && r.asset === '0.0.0' && BigInt(r.amount) <= MAX_TINYBAR));
const pay = wrapFetchWithPayment(fetch, client);

const body = { accountId: desk, agentId: flag('agent'), ledgerTopicId: flag('topic'), endpointUrl: flag('endpoint') };
const res = await pay(`${base}/audit`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
const header = res.headers.get('payment-response');
const settle = header ? decodePaymentResponseHeader(header) : null;
const json = (await res.json().catch(() => null)) as { data?: { auditId?: string } | null; error?: unknown } | null;
console.log(JSON.stringify({ http: res.status, auditId: json?.data?.auditId ?? null, settleTx: settle?.transaction ?? null, error: json?.error ?? null }));
process.exit(json?.data?.auditId ? 0 : 1);
