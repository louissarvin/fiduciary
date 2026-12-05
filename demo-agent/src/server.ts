import { createHash, timingSafeEqual } from 'node:crypto';
import Fastify, { type FastifyReply, type FastifyRequest } from 'fastify';
import { HTTPFacilitatorClient, x402ResourceServer, type RoutesConfig } from '@x402/core/server';
import type { PaymentPayload } from '@x402/core/types';
import { paymentMiddleware } from '@x402/fastify';
import { ExactHederaScheme } from '@x402/hedera/exact/server';
import { extractTransactionFromPayload, inspectHederaTransaction, type ExactHederaPayloadV2 } from '@x402/hedera';
import { z } from 'zod';
import { env, HBAR, NETWORK, PACK_CREDITS, PRICE_USD } from './config.ts';
import { runway } from './books.ts';
import { mirrorKey, verifyCredit } from './credit-auth.ts';
import { HaikuError, writeHaiku } from './haiku.ts';
import { getAccount, hashscanTx, toSdkTxId, transferHbar, verifyHbarTransfer, type Operator } from './hedera.ts';
import { petition, position, tick, type Desk } from './heartbeat.ts';
import { Ledger } from './ledger.ts';
import { NoCreditsError, type Store } from './store.ts';

export type Prices = { unitAtomic: bigint; packTinybar: bigint; haikuTinybar: bigint };
export type DeskServer = Desk & { ownerId: string; ledgerTopicId: string; prices: Prices };
export type DeskDeps = { store: Store; op: Operator; ownerId: string; ledgerTopicId: string; prices: Prices };

const Account = z.string().regex(/^0\.0\.\d{1,10}$/);
const TxId = z.string().regex(/^0\.0\.\d{1,10}[@-]\d{1,19}[.-]\d{1,9}$/);
const Topic = z.object({ topic: z.string().trim().min(1).max(80) });
const CreditBody = z.object({ accountId: Account, topic: z.string().trim().min(1).max(80), ts: z.number().int().positive(), signature: z.string().max(200) });
const PayableBody = z.object({
  supplier: Account,
  invoiceId: z.string().regex(/^[A-Za-z0-9._-]{1,32}$/),
  amountTinybars: z.string().regex(/^[1-9]\d{0,17}$/),
  dueTs: z.iso.datetime().optional(),
  memo: z.string().trim().min(1).max(200),
});

/** Stable key for a payment, identical in the handler and the settle hooks. */
const paymentKey = (p: PaymentPayload) => createHash('sha256').update(JSON.stringify(p.payload)).digest('hex');

/** Payer and tx id come from the signed transfer; the facilitator is only the fee payer. */
function paidContext(req: FastifyRequest) {
  const ctx = req.x402Context;
  if (!ctx) return null;
  const { asset, amount } = ctx.paymentRequirements;
  try {
    const tx = inspectHederaTransaction(extractTransactionFromPayload(ctx.paymentPayload.payload as ExactHederaPayloadV2));
    const legs = asset === HBAR ? tx.hbarTransfers : (tx.tokenTransfers[asset] ?? []);
    const payer = legs.find((l) => BigInt(l.amount) < 0n)?.accountId;
    if (!payer) return null;
    return { key: paymentKey(ctx.paymentPayload as PaymentPayload), payer, txId: toSdkTxId(tx.transactionId), asset, amount };
  } catch {
    return null;
  }
}

const isLoopback = (ip: string) => ip === '127.0.0.1' || ip === '::1' || ip === '::ffff:127.0.0.1';

export function buildServer(deps: DeskDeps) {
  const app = Fastify({ logger: { level: env.LOG_LEVEL }, bodyLimit: 8 * 1024 });
  const ledger = new Ledger(deps.store, deps.op, deps.ledgerTopicId, app.log);
  const d: DeskServer = { ...deps, ledger, unitAtomic: deps.prices.unitAtomic, log: app.log };
  const desk = d.op.id;

  app.setErrorHandler((err: Error & { statusCode?: number; validation?: unknown }, req, reply) => {
    const status = err.statusCode && err.statusCode < 500 ? err.statusCode : 500;
    if (status >= 500) req.log.error({ err }, 'request failed');
    return reply.code(status).send({ error: status >= 500 ? 'internal error' : err.message });
  });

  const settleLogged = (p: PaymentPayload, transaction: string) => {
    const key = paymentKey(p);
    const sold = d.store.settlePurchase(key, HBAR);
    if (sold) {
      app.log.info({ purchaseId: sold.purchase.id, customer: sold.purchase.customer, settledTx: transaction }, 'credit pack settled');
      if (toSdkTxId(transaction) !== sold.purchase.tx_id) app.log.warn({ expected: sold.purchase.tx_id, settledTx: transaction }, 'settled tx id differs');
    } else if (d.store.settleSale(key, HBAR) !== null) app.log.info({ settledTx: transaction }, 'haiku sale settled');
    else app.log.warn({ settledTx: transaction }, 'settlement with no pending row');
    void d.ledger.flush();
  };
  const failPayment = (p: PaymentPayload, why: string) => {
    const key = paymentKey(p);
    d.store.failPurchase(key);
    d.store.failSale(key);
    app.log.warn({ why }, 'payment not settled');
  };

  const facilitators = [env.X402_FACILITATOR_URL, env.X402_FALLBACK_FACILITATOR_URL].map((url) => new HTTPFacilitatorClient({ url, timeoutMs: 20_000 }));
  const x402 = new x402ResourceServer(facilitators)
    .register(NETWORK, new ExactHederaScheme())
    .onAfterSettle(async ({ result, paymentPayload, requirements }) => {
      if (requirements.payTo !== desk || !result.success) return;
      try {
        settleLogged(paymentPayload as PaymentPayload, result.transaction);
      } catch (e) {
        app.log.error({ err: (e as Error).message, settledTx: result.transaction }, 'post-settle booking failed');
      }
    })
    .onSettleFailure(async ({ paymentPayload, error }) => failPayment(paymentPayload as PaymentPayload, error.message))
    .onVerifiedPaymentCanceled(async ({ paymentPayload, reason }) => failPayment(paymentPayload as PaymentPayload, reason));

  // USDC first (spec), HBAR second: our buyers hold no testnet USDC.
  const accepts = (usd: string, tinybar: bigint) => [
    { scheme: 'exact', network: NETWORK, price: `$${usd}`, payTo: desk, maxTimeoutSeconds: 120 },
    { scheme: 'exact', network: NETWORK, price: { asset: HBAR, amount: tinybar.toString() }, payTo: desk, maxTimeoutSeconds: 120 },
  ];
  const base = (env.PUBLIC_URL ?? `http://localhost:${env.PORT}`).replace(/\/$/, '');
  const routes: RoutesConfig = {
    'POST /haiku': {
      accepts: accepts(PRICE_USD.haiku, d.prices.haikuTinybar),
      resource: `${base}/haiku`,
      description: 'One haiku on your topic, written to order. Body {topic}',
      mimeType: 'application/json',
      serviceName: 'Haiku Desk',
    },
    'GET /haiku': {
      accepts: accepts(PRICE_USD.haiku, d.prices.haikuTinybar),
      resource: `${base}/haiku`,
      description: 'One haiku, written to order. Query ?topic= (optional)',
      mimeType: 'application/json',
      serviceName: 'Haiku Desk',
    },
    'POST /credits': {
      accepts: accepts(PRICE_USD.pack, d.prices.packTinybar),
      resource: `${base}/credits`,
      description: `Prepaid pack of ${PACK_CREDITS} haiku credits, redeemable at POST /haiku/credit`,
      mimeType: 'application/json',
      serviceName: 'Haiku Desk',
    },
  };
  paymentMiddleware(app, routes, x402);

  app.get('/health', async () => ({ ok: true, agent: desk, ledgerTopicId: d.ledgerTopicId }));

  app.get('/books', async () => {
    const p = await position(d);
    return {
      agent: desk,
      owner: d.ownerId,
      ledgerTopicId: d.ledgerTopicId,
      asset: HBAR,
      creditUnitAtomic: d.prices.unitAtomic.toString(),
      prices: { haiku: { usd: PRICE_USD.haiku, tinybar: d.prices.haikuTinybar.toString() }, pack: { usd: PRICE_USD.pack, tinybar: d.prices.packTinybar.toString(), credits: PACK_CREDITS } },
      cashTinybars: p.cashAtomic.toString(),
      prepaidLiabilityAtomic: p.prepaidAtomic.toString(),
      payablesAtomic: p.payablesAtomic.toString(),
      burnPerDayAtomic: p.burnPerDayAtomic.toString(),
      totalCredits: d.store.totalCredits(),
      ...runway(p),
      freeAtomic: runway(p).freeAtomic.toString(),
    };
  });

  app.get<{ Params: { accountId: string } }>('/credits/:accountId', async (req, reply) => {
    const id = Account.safeParse(req.params.accountId);
    if (!id.success) return reply.code(400).send({ error: 'bad account id' });
    return { accountId: id.data, credits: d.store.creditsOf(id.data) };
  });

  app.post('/credits', async (req, reply) => {
    const paid = paidContext(req);
    if (!paid) return reply.code(400).send({ error: 'unsupported payment payload' });
    const purchaseId = d.store.recordPurchase({ payKey: paid.key, customer: paid.payer, credits: PACK_CREDITS, asset: paid.asset, paidAtomic: paid.amount, txId: paid.txId });
    // Only delivered if settlement succeeds; credits activate in onAfterSettle.
    return { purchaseId, customer: paid.payer, credits: PACK_CREDITS, txId: paid.txId, redeem: 'POST /haiku/credit' };
  });

  const sellHaiku = async (req: FastifyRequest, reply: FastifyReply, topic: string) => {
    const paid = paidContext(req);
    if (!paid) return reply.code(400).send({ error: 'unsupported payment payload' });
    const haiku = await writeHaikuOr503(topic, reply);
    if (haiku === null) return reply;
    const jobId = d.store.recordSale({ payKey: paid.key, customer: paid.payer, asset: paid.asset, amountAtomic: paid.amount, txId: paid.txId });
    return { haiku, jobId, txId: paid.txId };
  };

  app.post('/haiku', async (req, reply) => {
    const body = Topic.safeParse(req.body);
    if (!body.success) return reply.code(400).send({ error: 'body must be {topic: string up to 80 chars}' });
    return sellHaiku(req, reply, body.data.topic);
  });

  // Same sale for GET-only x402 clients (auditors' test buys); topic defaults when omitted.
  app.get('/haiku', async (req, reply) => {
    const body = Topic.safeParse({ topic: (req.query as { topic?: string }).topic ?? 'an honest audit' });
    if (!body.success) return reply.code(400).send({ error: 'topic must be a string up to 80 chars' });
    return sellHaiku(req, reply, body.data.topic);
  });

  app.post('/haiku/credit', async (req, reply) => {
    const body = CreditBody.safeParse(req.body);
    if (!body.success) return reply.code(400).send({ error: 'body must be {accountId, topic, ts, signature}' });
    const b = body.data;
    if (d.store.creditsOf(b.accountId) < 1) return reply.code(402).send({ error: 'no credits', buy: `${base}/credits` });
    const pub = mirrorKey((await getAccount(b.accountId))?.key ?? null);
    if (!pub || !verifyCredit(pub, b)) return reply.code(401).send({ error: 'bad or expired signature' });
    if (!d.store.claimSignature(createHash('sha256').update(b.signature).digest('hex'))) return reply.code(409).send({ error: 'signature already used' });
    const haiku = await writeHaikuOr503(b.topic, reply);
    if (haiku === null) return reply;
    try {
      const used = d.store.useCredit(b.accountId, d.prices.unitAtomic.toString());
      void d.ledger.flush();
      return { haiku, jobId: used.jobId, creditsLeft: used.customerCredits };
    } catch (e) {
      if (e instanceof NoCreditsError) return reply.code(402).send({ error: 'no credits', buy: `${base}/credits` });
      throw e;
    }
  });

  async function writeHaikuOr503(topic: string, reply: FastifyReply) {
    try {
      return await writeHaiku(topic);
    } catch (e) {
      reply.log.error({ err: (e as Error).message, haikuError: e instanceof HaikuError }, 'haiku generation failed');
      reply.code(503).send({ error: 'haiku desk is busy, try again' });
      return null;
    }
  }

  app.register(async (admin) => {
    const token = Buffer.from(env.ADMIN_TOKEN);
    admin.addHook('onRequest', async (req, reply) => {
      const given = Buffer.from((req.headers.authorization ?? '').replace(/^Bearer /, ''));
      const ok = isLoopback(req.ip) && given.length === token.length && timingSafeEqual(given, token);
      if (!ok) return reply.code(404).send({ error: 'not found' });
    });

    admin.post('/admin/payable', async (req, reply) => {
      const body = PayableBody.safeParse(req.body);
      if (!body.success) return reply.code(400).send({ error: 'bad payable', fields: body.error.issues.map((i) => i.path.join('.')) });
      const b = body.data;
      if (d.store.payable(b.supplier, b.invoiceId)) return reply.code(409).send({ error: 'invoice already booked' });
      const dueTs = b.dueTs ?? new Date(Date.now() + 7 * 86_400_000).toISOString();
      const seq = d.store.addPayable({ supplier: b.supplier, invoiceId: b.invoiceId, amountAtomic: b.amountTinybars, dueTs, memo: b.memo });
      return { seq, hcsTxId: await d.ledger.sent(seq) };
    });

    admin.post('/admin/pay-payable', async (req, reply) => {
      const body = z.object({ supplier: Account, invoiceId: z.string().max(32) }).safeParse(req.body);
      if (!body.success) return reply.code(400).send({ error: 'body must be {supplier, invoiceId}' });
      const { supplier, invoiceId } = body.data;
      const p = d.store.payable(supplier, invoiceId);
      if (!p) return reply.code(404).send({ error: 'unknown invoice' });
      if (p.paid_tx_id) return reply.code(409).send({ error: 'already paid', txId: p.paid_tx_id });
      const txId = await transferHbar(d.op, supplier, BigInt(p.amount_atomic), `haiku-desk pays ${invoiceId}`);
      const seq = d.store.markPayablePaid(supplier, invoiceId, p.amount_atomic, txId);
      return { txId, hashscan: hashscanTx(txId), seq, hcsTxId: await d.ledger.sent(seq) };
    });

    // Books money that already moved, after checking it on the mirror.
    admin.post('/admin/equity', async (req, reply) => {
      const body = z.object({ txId: TxId }).safeParse(req.body);
      if (!body.success) return reply.code(400).send({ error: 'body must be {txId}' });
      const txId = toSdkTxId(body.data.txId);
      if (d.store.get(`booked:${txId}`)) return reply.code(409).send({ error: 'already booked' });
      const amount = await verifyHbarTransfer(txId, d.ownerId, desk);
      const seq = d.store.db.transaction(() => {
        d.store.set(`booked:${txId}`, 'EQUITY_IN');
        return d.store.enqueue({ type: 'EQUITY_IN', from: d.ownerId, amountAtomic: amount.toString(), txId });
      })();
      return { amountTinybars: amount.toString(), seq, hcsTxId: await d.ledger.sent(seq) };
    });

    admin.post('/admin/cost', async (req, reply) => {
      const body = z.object({ vendor: Account, txId: TxId, memo: z.string().trim().min(1).max(200) }).safeParse(req.body);
      if (!body.success) return reply.code(400).send({ error: 'body must be {vendor, txId, memo}' });
      const txId = toSdkTxId(body.data.txId);
      if (d.store.get(`booked:${txId}`)) return reply.code(409).send({ error: 'already booked' });
      const amount = await verifyHbarTransfer(txId, desk, body.data.vendor);
      const seq = d.store.db.transaction(() => {
        d.store.set(`booked:${txId}`, 'COST');
        return d.store.enqueue({ type: 'COST', vendor: body.data.vendor, amountAtomic: amount.toString(), txId, memo: body.data.memo });
      })();
      return { amountTinybars: amount.toString(), seq, hcsTxId: await d.ledger.sent(seq) };
    });

    // Demo accelerator: pays most cash out to the owner so the insolvency rule trips on the next tick.
    admin.post('/admin/spend-down', async (req, reply) => {
      const body = z.object({ keepHbar: z.number().positive().max(10_000).optional() }).safeParse(req.body ?? {});
      if (!body.success) return reply.code(400).send({ error: 'body must be {keepHbar?: number}' });
      const keep = BigInt(Math.round((body.data.keepHbar ?? env.SPEND_DOWN_KEEP_HBAR) * 1e8));
      const feeFloat = 50_000_000n; // fees for the transfer and the heartbeat/petition posts
      const { cashAtomic } = await position(d);
      const amount = cashAtomic - keep - feeFloat;
      if (amount <= 0n) return reply.code(409).send({ error: 'nothing to spend down', cashTinybars: cashAtomic.toString() });
      const txId = await transferHbar(d.op, d.ownerId, amount, 'haiku-desk owner dividend');
      const seq = d.store.db.transaction(() => {
        d.store.set(`booked:${txId}`, 'COST');
        return d.store.enqueue({ type: 'COST', vendor: d.ownerId, amountAtomic: amount.toString(), txId, memo: 'owner dividend (spend-down)' });
      })();
      await d.ledger.sent(seq);
      await Bun.sleep(4_000); // let the mirror see the new balance before the tick reads it
      const t = await tick(d);
      return { dividendTxId: txId, amountTinybars: amount.toString(), hashscan: hashscanTx(txId), ...t };
    });

    admin.post('/admin/heartbeat', async () => tick(d));

    admin.post('/admin/petition', async (req, reply) => {
      const body = z.object({ chapter: z.enum(['7', '11', 'auto']).optional(), reason: z.string().trim().min(1).max(400).optional() }).safeParse(req.body ?? {});
      if (!body.success) return reply.code(400).send({ error: 'body must be {chapter?, reason?}' });
      if (d.store.get('petition_seq')) return reply.code(409).send({ error: 'petition already filed', seq: Number(d.store.get('petition_seq')) });
      const p = await position(d);
      const { runwayHours, freeAtomic } = runway(p);
      const reason = body.data.reason ?? `Owner-directed voluntary petition: free cash ${freeAtomic} tinybar, runway ${runwayHours} h`;
      return { petitionTxId: await petition(d, reason, runwayHours, body.data.chapter ?? 'auto'), runwayHours };
    });
  });

  return { app, desk: d };
}
