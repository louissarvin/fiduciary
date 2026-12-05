// File a creditor claim in an open case over real x402 (HBAR, payee locked to TRUSTEE).
// Usage: bun --env-file=.env --env-file=../demo-agent/.env scripts/file-claim.ts <ROLE> <caseId> <amountAtomic> [--note "..."] [--evidence txId,txId]
// ROLE names the env pair <ROLE>_ACCOUNT_ID / <ROLE>_PRIVATE_KEY, e.g. FAKE_CLAIMANT.
import { PrivateKey } from '@hiero-ledger/sdk';
import { x402Client } from '@x402/core/client';
import { decodePaymentResponseHeader } from '@x402/core/http';
import { wrapFetchWithPayment } from '@x402/fetch';
import { createClientHederaSigner } from '@x402/hedera';
import { ExactHederaScheme } from '@x402/hedera/exact/client';
import { NETWORK } from '../src/config/main-config.ts';
import { TRUSTEE, closeOperators } from '../src/lib/hedera/operators.ts';

const MAX_TINYBAR = 100_000_000n; // 1 HBAR ceiling for a $0.02 filing fee
const [role, caseId, amount, ...rest] = process.argv.slice(2);
const flag = (n: string) => {
  const i = rest.indexOf(`--${n}`);
  return i >= 0 ? rest[i + 1] : undefined;
};
if (!role || !caseId || !amount) throw new Error('usage: file-claim.ts <ROLE> <caseId> <amountAtomic> [--note ...] [--evidence a,b]');
const id = process.env[`${role}_ACCOUNT_ID`];
const key = process.env[`${role}_PRIVATE_KEY`];
if (!id || !key) throw new Error(`${role}_ACCOUNT_ID and ${role}_PRIVATE_KEY must be set`);
const base = (process.env.FIDUCIARY_URL ?? 'http://localhost:3700').replace(/\/$/, '');

try {
  const client = new x402Client()
    .register(NETWORK, new ExactHederaScheme(createClientHederaSigner(id, PrivateKey.fromStringECDSA(key))))
    .setSpendControls({ maxAmountPerPayment: '$0.05', allowedAssets: [{ network: NETWORK, asset: '0.0.0', maxAmountPerPayment: MAX_TINYBAR.toString() }] })
    .registerPolicy((_v, reqs) => reqs.filter((r) => r.payTo === TRUSTEE.id && r.asset === '0.0.0' && BigInt(r.amount) <= MAX_TINYBAR));
  const pay = wrapFetchWithPayment(fetch, client);

  const body = { amount, evidenceTxIds: (flag('evidence') ?? '').split(',').filter(Boolean), note: flag('note') };
  const res = await pay(`${base}/chapter/cases/${encodeURIComponent(caseId)}/claims`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
  const header = res.headers.get('payment-response');
  console.log(JSON.stringify({ claimant: id, http: res.status, settle: header ? decodePaymentResponseHeader(header) : null, response: await res.json() }, null, 1));
} finally {
  closeOperators();
}
