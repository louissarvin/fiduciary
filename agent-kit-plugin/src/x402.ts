import { AccountId, Hbar, TokenId, TransactionId, TransferTransaction, type Client } from '@hiero-ledger/sdk';
import { x402Client, type PaymentPolicy } from '@x402/core/client';
import type { PaymentPayload, PaymentRequirements } from '@x402/core/types';
import { decodePaymentRequiredHeader } from '@x402/core/http';
import { decodePaymentResponseHeader, wrapFetchWithPayment } from '@x402/fetch';
import { extractTransactionFromPayload, inspectHederaTransaction, type ClientHederaSigner, type ExactHederaPayloadV2 } from '@x402/hedera';
import { ExactHederaScheme } from '@x402/hedera/exact/client';
import { ENTITY_ID, HBAR, NETWORK, USDC, USDC_DECIMALS } from './config.ts';
import type { ExchangeRate } from './mirror.ts';
import { ceilDiv, fromAtomic } from './units.ts';

/**
 * Same transfer as @x402/hedera createClientHederaSigner, signed by the Agent Kit client's operator
 * (local key, KMS or HSM signer), so the plugin never sees a private key.
 */
export function operatorSigner(client: Client): ClientHederaSigner {
  const payer = client.operatorAccountId?.toString();
  if (!payer) throw new Error('The Agent Kit client has no operator, so it cannot sign the x402 payment');
  if (client.ledgerId && !client.ledgerId.isTestnet()) throw new Error('Fiduciary runs on Hedera testnet; the client is on another network');
  return {
    accountId: payer,
    async createPartiallySignedTransferTransaction(r: PaymentRequirements) {
      if (r.network !== NETWORK) throw new Error(`unsupported x402 network ${r.network}`);
      const feePayer = r.extra?.feePayer;
      // The fee payer owns the transaction id; never let a seller make the agent pay its own settlement fees.
      if (typeof feePayer !== 'string' || !ENTITY_ID.test(feePayer) || feePayer === payer) throw new Error('x402 feePayer must be a facilitator account');
      const amount = BigInt(r.amount);
      if (amount <= 0n) throw new Error('x402 amount must be positive');
      const tx = new TransferTransaction();
      if (r.asset === HBAR) {
        tx.addHbarTransfer(payer, Hbar.fromTinybars((-amount).toString())).addHbarTransfer(r.payTo, Hbar.fromTinybars(amount.toString()));
      } else if (r.asset === USDC) {
        const token = TokenId.fromString(r.asset);
        tx.addTokenTransfer(token, AccountId.fromString(payer), -amount).addTokenTransfer(token, AccountId.fromString(r.payTo), amount);
      } else throw new Error(`unsupported x402 asset ${r.asset}`);
      tx.setTransactionId(TransactionId.generate(AccountId.fromString(feePayer))).freezeWith(client);
      await tx.signWithOperator(client);
      return Buffer.from(tx.toBytes()).toString('base64');
    },
  };
}

export type FetchLike = (input: string | URL | Request, init?: RequestInit) => Promise<Response>;

export type PaymentLock = { payTo: string; maxUsdcAtomic: bigint; maxTinybar: bigint; prefer: 'USDC' | 'HBAR' };

/** Pinned payee, network, asset and cap. Only settle-after-handler flows, so a rejected request costs nothing. */
export function acceptable(r: PaymentRequirements, lock: PaymentLock): boolean {
  if (r.network !== NETWORK || r.scheme !== 'exact' || r.payTo !== lock.payTo) return false;
  const flow = r.extra?.paymentFlow;
  if (flow != null && flow !== 'authorization') return false;
  if (typeof r.amount !== 'string' || !/^\d{1,30}$/.test(r.amount)) return false;
  const amount = BigInt(r.amount);
  if (amount <= 0n) return false;
  if (r.asset === USDC) return amount <= lock.maxUsdcAtomic;
  if (r.asset === HBAR) return amount <= lock.maxTinybar;
  return false;
}

/** Filters to acceptable offers and puts the preferred asset first (the default selector takes the first). */
export const lockPolicy =
  (lock: PaymentLock): PaymentPolicy =>
  (_v, reqs) =>
    reqs.filter((r) => acceptable(r, lock)).sort((a, b) => Number(a.asset !== assetId(lock.prefer)) - Number(b.asset !== assetId(lock.prefer)));

const assetId = (a: 'USDC' | 'HBAR') => (a === 'USDC' ? USDC : HBAR);
export const assetName = (id: string) => (id === HBAR ? 'HBAR' : id === USDC ? 'USDC' : id);

/** Tinybar cap for a USD cap: the costlier of the current and next network rate, plus slippage. */
export function tinybarCap(usdMicro: bigint, rate: ExchangeRate, slippageBps: number): bigint {
  let max = 0n;
  for (const r of [rate.current_rate, rate.next_rate]) {
    if (!r || r.cent_equivalent <= 0 || r.hbar_equivalent <= 0) continue;
    const t = ceilDiv(usdMicro * BigInt(r.hbar_equivalent) * 100_000_000n, BigInt(r.cent_equivalent) * 10_000n);
    if (t > max) max = t;
  }
  if (max === 0n) throw new Error('mirror exchange rate unavailable');
  return ceilDiv(max * BigInt(10_000 + slippageBps), 10_000n);
}

export function x402ClientFor(signer: ClientHederaSigner, lock: PaymentLock) {
  return new x402Client()
    .register(NETWORK, new ExactHederaScheme(signer))
    .setSpendControls({
      maxAmountPerPayment: `$${fromAtomic(lock.maxUsdcAtomic, USDC_DECIMALS)}`,
      allowedAssets: [{ network: NETWORK, asset: HBAR, maxAmountPerPayment: lock.maxTinybar.toString() }],
    })
    .registerPolicy(lockPolicy(lock));
}

/** Transaction id the payer froze into the signed transfer; known before settlement. */
export function payloadTxId(p: PaymentPayload): string | null {
  try {
    return inspectHederaTransaction(extractTransactionFromPayload(p.payload as ExactHederaPayloadV2)).transactionId;
  } catch {
    return null;
  }
}

export type Settlement = ReturnType<typeof decodePaymentResponseHeader>;
export type PaidResponse = {
  httpStatus: number;
  body: unknown;
  settlement: Settlement | null;
  /** Signed transfer, if one was created. On an ambiguous outcome look it up on the mirror before retrying. */
  payment: { txId: string | null; asset: string; amount: string; payTo: string } | null;
};

export class PaymentRefusedError extends Error {}

/**
 * Unsigned request to read the seller's 402 and check it against the lock. Used before any irreversible
 * step so a wrong payee or price aborts with nothing executed. The paid call is still locked afterwards.
 */
export async function probeOffers(url: string, body: unknown, lock: PaymentLock, fetchImpl: FetchLike = (i, init) => fetch(i, init)): Promise<PaymentRequirements> {
  const res = await fetchImpl(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(15_000),
  });
  await res.text().catch(() => '');
  const header = res.headers.get('PAYMENT-REQUIRED');
  if (res.status !== 402 || !header) throw new PaymentRefusedError(`Expected a 402 payment offer from ${new URL(url).pathname}, got HTTP ${res.status}`);
  let offers: PaymentRequirements[];
  try {
    offers = decodePaymentRequiredHeader(header).accepts;
  } catch {
    throw new PaymentRefusedError('Unreadable 402 payment offer');
  }
  const ok = lockPolicy(lock)(2, offers);
  if (!ok.length) {
    const seen = offers.map((r) => `${r.amount} ${assetName(r.asset)} to ${r.payTo}`).join(', ');
    throw new PaymentRefusedError(`Payment refused before any step ran: no offer fits payee ${lock.payTo} and the price cap (offered: ${seen || 'nothing'})`);
  }
  return ok[0]!;
}

/** One paid JSON POST. Throws PaymentRefusedError when no offer fits the lock; nothing is signed then. */
export async function paidPost(
  url: string,
  body: unknown,
  signer: ClientHederaSigner,
  lock: PaymentLock,
  fetchImpl: FetchLike = (i, init) => fetch(i, init),
  timeoutMs = 90_000,
): Promise<PaidResponse> {
  let payment: PaidResponse['payment'] = null;
  const client = x402ClientFor(signer, lock).onAfterPaymentCreation(async ({ paymentPayload, selectedRequirements: r }) => {
    payment = { txId: payloadTxId(paymentPayload), asset: r.asset, amount: r.amount, payTo: r.payTo };
  });
  let res: Response;
  try {
    res = await wrapFetchWithPayment(fetchImpl as typeof fetch, client)(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    if (!payment && /payment payload|spendControls|filtered out|No network\/scheme|recognized paymentFlow/.test(msg)) {
      throw new PaymentRefusedError(`Payment refused before signing (payee, asset or price outside the pinned limits): ${msg}`);
    }
    throw e;
  }
  const header = res.headers.get('PAYMENT-RESPONSE') ?? res.headers.get('X-PAYMENT-RESPONSE');
  let settlement: Settlement | null = null;
  try {
    settlement = header ? decodePaymentResponseHeader(header) : null;
  } catch {
    settlement = null;
  }
  const text = await res.text();
  let parsed: unknown = text;
  try {
    parsed = text ? JSON.parse(text) : null;
  } catch {
    // non-JSON body stays as text
  }
  return { httpStatus: res.status, body: parsed, settlement, payment };
}
