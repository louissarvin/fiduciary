import https from 'node:https';
import dns from 'node:dns/promises';
import ipaddr from 'ipaddr.js';
import { x402Client } from '@x402/core/client';
import { decodePaymentRequiredHeader, decodePaymentResponseHeader } from '@x402/core/http';
import { wrapFetchWithPayment } from '@x402/fetch';
import { createClientHederaSigner } from '@x402/hedera';
import { ExactHederaScheme } from '@x402/hedera/exact/client';
import { NETWORK } from '../../config/main-config.ts';
import { AUDITOR } from '../../lib/hedera/operators.ts';
import { toMirrorTxId } from '../../lib/hedera/ids.ts';
import { tinybarForCents } from '../../lib/pricing.ts';
import { bookEntry } from '../books/ledger.ts';
import { HBAR } from './constants.ts';

export class SsrfError extends Error {}

const MAX_BODY = 256 * 1024;
const TIMEOUT_MS = 10_000;
export const TEST_BUY_CAP_CENTS = 10n;

/** Every A/AAAA answer must be public unicast (IPv4-mapped addresses are unmapped first). */
export async function resolvePublic(host: string): Promise<{ address: string; family: 4 | 6 }> {
  const addrs = ipaddr.isValid(host)
    ? [{ address: host, family: ipaddr.parse(host).kind() === 'ipv6' ? 6 : 4 }]
    : await dns.lookup(host, { all: true, verbatim: true });
  if (!addrs.length) throw new SsrfError('no address');
  for (const a of addrs) if (ipaddr.process(a.address).range() !== 'unicast') throw new SsrfError(`blocked address range for ${host}`);
  return addrs[0] as { address: string; family: 4 | 6 };
}

/**
 * fetch-compatible adapter: https only, connects to the pre-validated IP (defeats DNS rebinding)
 * while keeping the hostname for SNI, never follows redirects, 10 s hard timeout, 256 KB body cap.
 */
export function guardedFetch(onResponse?: (r: Response) => void) {
  return async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const req = input instanceof Request ? new Request(input, init) : new Request(String(input), init);
    const u = new URL(req.url);
    if (u.protocol !== 'https:') throw new SsrfError('https only');
    if (u.username || u.password) throw new SsrfError('credentials in url');
    const host = u.hostname.replace(/^\[|\]$/g, '');
    const pinned = await resolvePublic(host);
    const body = req.body ? Buffer.from(await req.arrayBuffer()) : undefined;
    const headers: Record<string, string> = {};
    req.headers.forEach((v, k) => (headers[k] = v));
    const res = await new Promise<Response>((resolve, reject) => {
      const lookup = (_h: string, o: { all?: boolean } | undefined, cb: (...a: unknown[]) => void) =>
        o?.all ? cb(null, [pinned]) : cb(null, pinned.address, pinned.family);
      const r = https.request(
        {
          hostname: host,
          port: u.port || 443,
          path: `${u.pathname}${u.search}`,
          method: req.method,
          headers,
          timeout: TIMEOUT_MS,
          lookup: lookup as unknown as https.RequestOptions['lookup'],
        },
        (res) => {
          const chunks: Buffer[] = [];
          let size = 0;
          res.on('data', (c: Buffer) => {
            size += c.length;
            if (size > MAX_BODY) return r.destroy(new Error('response too large'));
            chunks.push(c);
          });
          res.on('end', () => {
            const h = new Headers();
            for (const [k, v] of Object.entries(res.headers)) if (v !== undefined) h.set(k, Array.isArray(v) ? v.join(', ') : String(v));
            const status = res.statusCode ?? 502;
            const noBody = status === 204 || status === 304 || req.method === 'HEAD';
            resolve(new Response(noBody ? null : Buffer.concat(chunks), { status, headers: h }));
          });
          res.on('error', reject);
        },
      );
      const hard = setTimeout(() => r.destroy(new Error('timeout')), TIMEOUT_MS);
      r.on('close', () => clearTimeout(hard));
      r.on('timeout', () => r.destroy(new Error('timeout')));
      r.on('error', reject);
      if (body) r.write(body);
      r.end();
    });
    onResponse?.(res);
    return res;
  };
}

export type TestBuy = {
  url: string;
  status: 'PAID' | 'FREE' | 'REJECTED' | 'ERROR';
  httpStatus: number | null;
  offers: { scheme: string; network: string; asset: string; amount: string; payTo: string }[];
  paid: { asset: string; amount: string; settleTxId: string | null } | null;
  delivered: boolean;
  contentType: string | null;
  bytes: number | null;
  latencyMs: number;
  reason: string | null;
};

// Concurrent identical calls each sign a fresh transfer: serialize purchases per seller.
const locks = new Map<string, Promise<unknown>>();
const serial = <T>(key: string, fn: () => Promise<T>): Promise<T> => {
  const run = (locks.get(key) ?? Promise.resolve()).then(fn, fn);
  locks.set(key, run.catch(() => undefined));
  return run;
};

/** Why each 402 offer is not payable: payee must be the auditee, HBAR exact transfer, under the cap. */
type Offer = { scheme: string; network: string; asset: string; amount: string; payTo: string; extra?: Record<string, unknown> };

export function offerProblem(r: Offer, auditee: string, capTinybar: bigint): string | null {
  if (r.network !== NETWORK || r.scheme !== 'exact') return `unsupported ${r.scheme} on ${r.network}`;
  if (r.payTo !== auditee) return `payTo ${r.payTo} is not the audited account`;
  if (r.asset !== HBAR) return `asset ${r.asset} (Fiduciary test buys pay HBAR)`;
  const method = r.extra?.assetTransferMethod;
  if (method !== undefined && method !== null && method !== 'cryptoTransfer') return `transfer method ${String(method)}`;
  if (!/^\d+$/.test(r.amount) || BigInt(r.amount) > capTinybar) return `price ${r.amount} tinybar over the ${capTinybar} cap`;
  return null;
}

/** Pays `url` once as AUDITOR if it charges the auditee's account up to $0.10 in HBAR; records what came back. */
export function testBuy(url: string, auditee: string): Promise<TestBuy> {
  return serial(url, async () => {
    const t0 = performance.now();
    const out: TestBuy = { url, status: 'ERROR', httpStatus: null, offers: [], paid: null, delivered: false, contentType: null, bytes: null, latencyMs: 0, reason: null };
    try {
      const cap = await tinybarForCents(TEST_BUY_CAP_CENTS);
      const client = new x402Client()
        .register(NETWORK, new ExactHederaScheme(createClientHederaSigner(AUDITOR.id, AUDITOR.key)))
        .setSpendControls({ maxAmountPerPayment: '$0.10', allowedAssets: [{ network: NETWORK, asset: HBAR, maxAmountPerPayment: cap.toString() }] })
        .registerPolicy((_v, reqs) => reqs.filter((r) => offerProblem(r, auditee, cap) === null));
      const capture = (r: Response) => {
        const h = r.headers.get('payment-required');
        if (r.status !== 402 || !h || out.offers.length) return;
        try {
          out.offers = decodePaymentRequiredHeader(h).accepts.slice(0, 5).map((a) => ({ scheme: a.scheme, network: a.network, asset: a.asset, amount: a.amount, payTo: a.payTo }));
        } catch {
          // v1 servers put requirements in the body; the client still parses them
        }
      };
      // Bun's fetch type carries extra statics the wrapper never uses.
      const pay = wrapFetchWithPayment(guardedFetch(capture) as unknown as typeof fetch, client);
      let res: Response;
      try {
        res = await pay(url, { method: 'GET', headers: { accept: 'application/json' } });
      } catch (e) {
        if (e instanceof SsrfError) throw e;
        out.status = out.offers.length ? 'REJECTED' : 'ERROR';
        const problems = out.offers.map((o) => offerProblem(o, auditee, cap)).filter(Boolean);
        out.reason = (problems.length ? problems.join('; ') : (e as Error).message).slice(0, 300);
        return out;
      }
      out.httpStatus = res.status;
      out.contentType = res.headers.get('content-type');
      out.bytes = (await res.arrayBuffer()).byteLength;
      const settle = res.headers.get('payment-response') ?? res.headers.get('x-payment-response');
      if (settle) {
        const s = decodePaymentResponseHeader(settle);
        const offer = out.offers.find((o) => o.asset === HBAR && o.payTo === auditee);
        out.paid = { asset: HBAR, amount: s.amount ?? offer?.amount ?? '0', settleTxId: s.success ? (toMirrorTxId(s.transaction) ?? s.transaction) : null };
        out.status = s.success ? 'PAID' : 'ERROR';
        out.delivered = s.success && res.status >= 200 && res.status < 300;
        if (!s.success) out.reason = `settlement failed: ${s.errorReason ?? 'unknown'}`;
        if (s.success && out.paid.settleTxId) {
          await bookEntry({ type: 'COST', category: 'TEST_BUY', amountAtomic: out.paid.amount, asset: 'HBAR', counterparty: auditee, txId: out.paid.settleTxId, note: `test buy ${new URL(url).host}` });
        }
      } else if (res.status === 402) {
        out.status = 'REJECTED';
        out.reason = 'endpoint still asks for payment';
      } else {
        out.status = res.status < 400 ? 'FREE' : 'ERROR';
        out.delivered = res.status < 300;
        if (res.status >= 300) out.reason = `http ${res.status}${res.status < 400 ? ' (redirects are not followed)' : ''}`;
      }
      return out;
    } catch (e) {
      out.status = 'ERROR';
      out.reason = (e instanceof SsrfError ? `blocked: ${e.message}` : (e as Error).message).slice(0, 300);
      return out;
    } finally {
      out.latencyMs = Math.round(performance.now() - t0);
    }
  });
}
