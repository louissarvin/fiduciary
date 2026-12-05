import type { z } from 'zod';
import type { Client } from '@hiero-ledger/sdk';
import { isReturnBytesMode, type Context } from '@hashgraph/hedera-agent-kit';
import type { ClientHederaSigner } from '@x402/hedera';
import { baseUrlOf, capUsdMicro, HBAR_DECIMALS, USDC, USDC_DECIMALS, type PricedRoute, type ResolvedOptions } from '../config.ts';
import { hashscan, Mirror } from '../mirror.ts';
import { fromAtomic, toAtomic } from '../units.ts';
import { assetName, operatorSigner, paidPost, probeOffers, tinybarCap, type FetchLike, type PaidResponse, type PaymentLock } from '../x402.ts';

/** Test seam: everything that talks to the network goes through these. */
export type Deps = { fetch: FetchLike };
export const defaultDeps: Deps = { fetch: (i, init) => fetch(i, init) };

export type ApiError = { code: string; message: string; details?: unknown };
type Envelope<T> = { success?: boolean; data?: T | null; error?: ApiError | null };

/** Fiduciary wraps every response as { success, error, data }. */
export function unwrap<T>(body: unknown): { data: T | null; error: ApiError | null } {
  if (!body || typeof body !== 'object') return { data: null, error: null };
  const e = body as Envelope<T>;
  return { data: e.data ?? null, error: e.error ?? null };
}

export async function getJson<T>(deps: Deps, url: string): Promise<{ status: number; data: T | null; error: ApiError | null }> {
  const r = await deps.fetch(url, { signal: AbortSignal.timeout(15_000), headers: { accept: 'application/json' } });
  let body: unknown = null;
  try {
    body = await r.json();
  } catch {
    body = null;
  }
  return { status: r.status, ...unwrap<T>(body) };
}

/** Schema parse with a one-line error the model can act on. */
export function parseParams<S extends z.ZodType>(schema: S, params: unknown): z.output<S> {
  const r = schema.safeParse(params);
  if (r.success) return r.data;
  throw new Error(`Invalid parameters: ${r.error.issues.map((i) => `${i.path.join('.') || 'params'}: ${i.message}`).join('; ')}`);
}

/** x402 needs a signature now, so only modes where the client operator signs can pay. */
export function payerSigner(client: Client, context: Context): ClientHederaSigner {
  if (isReturnBytesMode(context.mode)) {
    throw new Error('Paying Fiduciary over x402 needs a signature from the agent account; RETURN_BYTES mode never signs. Use AUTONOMOUS mode.');
  }
  const signer = operatorSigner(client);
  if (context.accountId && context.accountId !== signer.accountId) {
    throw new Error(`context.accountId ${context.accountId} is not the client operator ${signer.accountId}; the operator pays`);
  }
  return signer;
}

export type PaymentPlan = {
  url: string;
  payTo: string;
  maxUsd: string;
  maxTinybar: string;
  prefer: 'USDC' | 'HBAR';
};

export async function planPayment(o: ResolvedOptions, mirror: Mirror, route: PricedRoute, path: string, payTo: string, payer: string): Promise<PaymentPlan> {
  const usd = capUsdMicro(o, route);
  const rate = await mirror.exchangeRate();
  if (!rate) throw new Error('Could not read the HBAR exchange rate from the mirror node');
  let prefer: 'USDC' | 'HBAR' = o.payWith === 'auto' ? 'HBAR' : o.payWith;
  if (o.payWith === 'auto' && (await mirror.tokenBalance(payer, USDC)) >= usd) prefer = 'USDC';
  return {
    url: `${baseUrlOf(o)}${path}`,
    payTo,
    maxUsd: fromAtomic(usd, USDC_DECIMALS),
    maxTinybar: tinybarCap(usd, rate, o.hbarRateSlippageBps).toString(),
    prefer,
  };
}

export const lockOf = (p: PaymentPlan): PaymentLock => ({
  payTo: p.payTo,
  maxUsdcAtomic: toAtomic(p.maxUsd, USDC_DECIMALS),
  maxTinybar: BigInt(p.maxTinybar),
  prefer: p.prefer,
});

export const probe = (deps: Deps, plan: PaymentPlan, body: unknown) => probeOffers(plan.url, body, lockOf(plan), deps.fetch);

export const pay = (deps: Deps, plan: PaymentPlan, body: unknown, signer: ClientHederaSigner) => paidPost(plan.url, body, signer, lockOf(plan), deps.fetch);

/** Decimal-string view of what was paid; amounts never leave the plugin as bigint. */
export function paymentView(p: PaidResponse) {
  const pay = p.payment;
  const asset = pay ? assetName(pay.asset) : null;
  const decimals = asset === 'HBAR' ? HBAR_DECIMALS : USDC_DECIMALS;
  const settledTx = p.settlement?.success ? p.settlement.transaction : null;
  return {
    payTo: pay?.payTo ?? null,
    asset,
    amount: pay ? fromAtomic(BigInt(pay.amount), decimals) : null,
    amountAtomic: pay?.amount ?? null,
    settled: Boolean(settledTx),
    transactionId: settledTx ?? pay?.txId ?? null,
    link: settledTx ? hashscan.tx(settledTx) : null,
  };
}

/** Why a paid call did not go through. The seller cancels settlement on any status >= 400, so the agent was not charged. */
export function failureOf(p: PaidResponse, what: string): Error {
  const { error } = unwrap(p.body);
  if (p.httpStatus === 402) {
    const reason = p.settlement?.errorReason ?? p.settlement?.errorMessage ?? 'payment was not accepted';
    return new Error(`${what}: payment not settled (${reason}). Check ${p.payment?.txId ?? 'the payer account'} on the mirror before retrying.`);
  }
  if (p.httpStatus >= 500) {
    return new Error(`${what}: server error ${p.httpStatus}${error ? ` ${error.code}` : ''}. Settlement may be indeterminate; check ${p.payment?.txId ?? 'the payer account'} on the mirror before retrying.`);
  }
  const details = error?.details ? ` ${JSON.stringify(error.details).slice(0, 1500)}` : '';
  return new Error(`${what}: ${p.httpStatus} ${error?.code ?? 'REQUEST_FAILED'} ${error?.message ?? ''}${details}. No fee was charged.`.replace(/\s+/g, ' ').trim());
}

export const tinybarToHbar = (t: string | bigint) => fromAtomic(BigInt(t), HBAR_DECIMALS);
