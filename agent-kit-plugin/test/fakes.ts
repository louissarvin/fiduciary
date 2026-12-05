import { Client, PrivateKey, Transaction, TransferTransaction } from '@hiero-ledger/sdk';
import { AgentMode, type Context, type ExecuteStrategyResult, type TransactionStrategy } from '@hashgraph/hedera-agent-kit';
import { decodePaymentSignatureHeader, encodePaymentRequiredHeader, encodePaymentResponseHeader } from '@x402/core/http';
import type { PaymentRequirements } from '@x402/core/types';
import { FIDUCIARY_TESTNET, HBAR, NETWORK, USDC } from '../src/config.ts';
import { SELECTOR } from '../src/mirror.ts';

export const FACILITATOR = '0.0.9185802';
export const AGENT = '0.0.5005';

/** Kit-style client: operator set, no network traffic until something executes. */
export function makeClient(accountId = AGENT) {
  const key = PrivateKey.generateECDSA();
  const client = Client.forTestnet({ scheduleNetworkUpdate: false }).setOperator(accountId, key);
  return { client, key, accountId, evm: `0x${key.publicKey.toEvmAddress()}` };
}

export const offer = (o: Partial<PaymentRequirements> & { amount: string }): PaymentRequirements => ({
  scheme: 'exact',
  network: NETWORK,
  asset: USDC,
  payTo: FIDUCIARY_TESTNET.auditorAccountId,
  maxTimeoutSeconds: 120,
  extra: { feePayer: FACILITATOR },
  ...o,
});

type Paid = { path: string; tx: TransferTransaction; txId: string; verified: boolean; requirements: PaymentRequirements; body: unknown };
type Handler = (req: Request, url: URL) => Response | null | Promise<Response | null>;

export const envelope = (data: unknown, status = 200, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify({ success: status < 400, error: null, data }), { status, headers: { 'content-type': 'application/json', ...headers } });
export const failure = (status: number, code: string, message: string, details?: unknown) =>
  new Response(JSON.stringify({ success: false, error: { code, message, details }, data: null }), { status, headers: { 'content-type': 'application/json' } });

/**
 * One local server playing Fiduciary, its facilitator and the mirror node. Paid routes answer 402 with `accepts`,
 * then verify the payer signature on the retry and "settle" by echoing the frozen tx id.
 */
export function fakeWorld(opts: { payerKey: PrivateKey; accepts: Record<string, PaymentRequirements[]>; routes?: Handler; mirror?: Handler }) {
  const paid: Paid[] = [];
  const seen: string[] = [];
  const server = Bun.serve({
    port: 0,
    async fetch(req) {
      const url = new URL(req.url);
      seen.push(`${req.method} ${url.pathname}${req.headers.has('PAYMENT-SIGNATURE') ? ' +sig' : ''}`);
      if (url.pathname.startsWith('/mirror/')) {
        const sub = new URL(req.url.replace('/mirror/', '/'));
        return (await opts.mirror?.(req, sub)) ?? (await defaultMirror(sub)) ?? new Response('{}', { status: 404 });
      }
      const accepts = req.method === 'POST' ? matchAccepts(opts.accepts, url.pathname) : undefined;
      if (accepts) {
        const sig = req.headers.get('PAYMENT-SIGNATURE');
        if (!sig) {
          const header = encodePaymentRequiredHeader({ x402Version: 2, resource: { url: req.url, mimeType: 'application/json' }, accepts });
          return new Response('{}', { status: 402, headers: { 'PAYMENT-REQUIRED': header, 'content-type': 'application/json' } });
        }
        const payload = decodePaymentSignatureHeader(sig);
        const tx = Transaction.fromBytes(Buffer.from(String(payload.payload.transaction), 'base64')) as TransferTransaction;
        const txId = tx.transactionId!.toString();
        const body = await req.json();
        paid.push({ path: url.pathname, tx, txId, verified: opts.payerKey.publicKey.verifyTransaction(tx), requirements: payload.accepted, body });
        const res = await opts.routes?.(req, url);
        if (!res || res.status >= 400) return res ?? new Response('{}', { status: 404 });
        const settle = encodePaymentResponseHeader({ success: true, transaction: txId, network: NETWORK, payer: AGENT });
        const headers = new Headers(res.headers);
        headers.set('PAYMENT-RESPONSE', settle);
        return new Response(await res.text(), { status: res.status, headers });
      }
      return (await opts.routes?.(req, url)) ?? new Response('{}', { status: 404 });
    },
  });
  const base = `http://127.0.0.1:${server.port}`;
  return { base, mirrorUrl: `${base}/mirror`, paid, seen, stop: () => server.stop(true) };
}

function matchAccepts(map: Record<string, PaymentRequirements[]>, path: string) {
  for (const [pattern, accepts] of Object.entries(map)) {
    if (new RegExp(`^${pattern.replace(/:[a-zA-Z]+/g, '[^/]+')}$`).test(path)) return accepts;
  }
  return undefined;
}

// HBAR at $0.048: 30000 hbar = 144000 cents.
export const RATE = {
  current_rate: { cent_equivalent: 144_000, hbar_equivalent: 30_000, expiration_time: 1 },
  next_rate: { cent_equivalent: 144_000, hbar_equivalent: 30_000, expiration_time: 2 },
};

function defaultMirror(url: URL): Response | null {
  const p = url.pathname;
  if (p === '/network/exchangerate') return Response.json(RATE);
  if (/^\/accounts\/[^/]+\/tokens$/.test(p)) return Response.json({ tokens: [] });
  if (/^\/transactions\//.test(p)) return Response.json({ transactions: [{ result: 'SUCCESS' }] });
  return null;
}

export const word = (hex: string) => `0x${hex.replace(/^0x/, '').padStart(64, '0')}`;

/** Mirror stub for the ERC-8004 registry, accounts, allowances, topics. */
export function identityMirror(s: {
  accounts: Record<string, { account: string; key: PrivateKey }>;
  owner: string;
  approved?: string;
  wallet?: string;
  consents?: { payer: string; body: unknown }[];
  hbarAllowance?: string;
}): Handler {
  const view = (a: { account: string; key: PrivateKey }) => ({
    account: a.account,
    evm_address: `0x${a.key.publicKey.toEvmAddress()}`,
    key: { _type: 'ECDSA_SECP256K1', key: a.key.publicKey.toStringRaw() },
    balance: { balance: 100_000_000_000, tokens: [] },
  });
  return async (req, url) => {
    const p = url.pathname;
    if (p === '/contracts/call') {
      const { data } = (await req.json()) as { data: string };
      const sel = data.slice(2, 10);
      if (sel === SELECTOR.ownerOf) return Response.json({ result: word(s.owner) });
      if (sel === SELECTOR.getApproved) return Response.json({ result: word(s.approved ?? '0') });
      if (sel === SELECTOR.getAgentWallet) return Response.json({ result: word(s.wallet ?? '0') });
      return new Response('{}', { status: 400 });
    }
    let m = /^\/accounts\/([^/]+)\/allowances\/crypto$/.exec(p);
    if (m) return Response.json({ allowances: s.hbarAllowance ? [{ spender: url.searchParams.get('spender.id'), amount: Number(s.hbarAllowance) }] : [] });
    if (/\/allowances\/tokens$/.test(p)) return Response.json({ allowances: [] });
    m = /^\/accounts\/([^/]+)$/.exec(p);
    if (m) {
      const id = decodeURIComponent(m[1]!);
      const hit = Object.values(s.accounts).find((a) => a.account === id || `0x${a.key.publicKey.toEvmAddress()}` === id);
      return hit ? Response.json(view(hit)) : new Response('{}', { status: 404 });
    }
    m = /^\/topics\/([^/]+)\/messages$/.exec(p);
    if (m) {
      const messages = (s.consents ?? []).map((c, i) => ({
        consensus_timestamp: `${1_700_000_000 + i}.000000000`,
        message: Buffer.from(JSON.stringify(c.body)).toString('base64'),
        payer_account_id: c.payer,
        sequence_number: i + 1,
        chunk_info: { total: 1 },
      }));
      return Response.json({ messages: messages.reverse(), links: { next: null } });
    }
    m = /^\/topics\/([^/]+)$/.exec(p);
    if (m) return Response.json({ topic_id: m[1], submit_key: { _type: 'ECDSA_SECP256K1', key: 'aa' } });
    return null;
  };
}

/** CUSTOM_EXECUTE_TX strategy that records transactions instead of submitting them. */
export function recordingStrategy() {
  const txs: Transaction[] = [];
  let n = 0;
  const strategy: TransactionStrategy<ExecuteStrategyResult> = {
    async handle(tx) {
      txs.push(tx);
      const transactionId = `${AGENT}@1700000000.00000000${++n}`;
      return { raw: { status: 'SUCCESS', accountId: null, tokenId: null, serials: [], transactionId, topicId: null, scheduleId: null }, humanMessage: 'recorded' };
    },
  };
  return { strategy, txs };
}

export const ctx = (mode: AgentMode, extra: Partial<Context> = {}): Context => ({ mode, accountId: AGENT, ...extra });
export { HBAR, USDC };
