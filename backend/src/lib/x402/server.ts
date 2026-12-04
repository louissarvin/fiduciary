import { createHash } from 'node:crypto';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { HTTPFacilitatorClient, x402ResourceServer } from '@x402/core/server';
import type { PaymentPayload } from '@x402/core/types';
import { paymentMiddleware } from '@x402/fastify';
import { declareDiscoveryExtension, type DeclareBodyDiscoveryExtensionConfig } from '@x402/extensions/bazaar';
import { ExactHederaScheme } from '@x402/hedera/exact/server';
import { extractTransactionFromPayload, inspectHederaTransaction, type ExactHederaPayloadV2 } from '@x402/hedera';
import { env, NETWORK, USDC_TOKEN_ID } from '../../config/main-config.ts';
import { prisma } from '../prisma.ts';
import { tinybarForCents } from '../pricing.ts';
import { AUDITOR, TRUSTEE } from '../hedera/operators.ts';

export type RefType = 'AUDIT' | 'PREMORTEM' | 'ENROLLMENT' | 'CLAIM';
type Promoter = (refId: string, settledTxId: string) => Promise<void>;

// Each module registers how its PENDING_PAYMENT row becomes live once money has moved.
const promoters = new Map<RefType, Promoter>();
export const onSettled = (ref: RefType, fn: Promoter) => promoters.set(ref, fn);
const failers = new Map<RefType, Promoter>();
export const onSettleFailed = (ref: RefType, fn: Promoter) => failers.set(ref, fn);

/** Stable key for a payment, identical in the handler and in settle hooks. */
export const paymentKey = (p: Pick<PaymentPayload, 'payload'>) => createHash('sha256').update(JSON.stringify(p.payload)).digest('hex');

export type PaidContext = { key: string; payer: string; txId: string; asset: string; amount: string; payTo: string };

/** Payer and settlement tx id from the signed transfer (cryptoTransfer payloads). Null if not decodable. */
export function paidContext(req: FastifyRequest): PaidContext | null {
  const ctx = req.x402Context;
  if (!ctx) return null;
  const { asset, amount, payTo } = ctx.paymentRequirements;
  try {
    const tx = inspectHederaTransaction(extractTransactionFromPayload(ctx.paymentPayload.payload as ExactHederaPayloadV2));
    const legs = asset === '0.0.0' ? tx.hbarTransfers : (tx.tokenTransfers[asset] ?? []);
    const payer = legs.find((l) => BigInt(l.amount) < 0n)?.accountId;
    if (!payer) return null;
    return { key: paymentKey(ctx.paymentPayload), payer, txId: tx.transactionId, asset, amount, payTo };
  } catch {
    return null;
  }
}

/** Record the pending payment; settlement promotes it. Call inside the paid handler before returning 2xx. */
export const recordPayment = (route: string, p: PaidContext, refType: RefType, refId: string) =>
  prisma.payment.create({
    data: { txId: p.key, route, payer: p.payer, payTo: p.payTo, asset: p.asset, amount: p.amount, status: 'PENDING', refType, refId },
  });

const accepts = (usd: string, cents: bigint, payTo: string) => [
  { scheme: 'exact', network: NETWORK, price: `$${usd}`, payTo, maxTimeoutSeconds: 120 },
  // Price is a function of the hourly network rate, so the 402 and the paid retry match.
  { scheme: 'exact', network: NETWORK, price: async () => ({ asset: '0.0.0', amount: (await tinybarForCents(cents)).toString() }), payTo, maxTimeoutSeconds: 120 },
];

export const PRICES = {
  audit: { usd: '1.00', cents: 100n },
  premortem: { usd: '0.05', cents: 5n },
  enroll: { usd: '0.25', cents: 25n },
  claim: { usd: '0.02', cents: 2n },
} as const;

export function buildResourceServer() {
  const facilitators = [env.X402_FACILITATOR_URL, env.X402_FALLBACK_FACILITATOR_URL].map(
    (url) => new HTTPFacilitatorClient({ url, timeoutMs: 20_000 }),
  );
  return new x402ResourceServer(facilitators)
    .register(NETWORK, new ExactHederaScheme())
    .onAfterSettle(async ({ result, paymentPayload }) => {
      const key = paymentKey(paymentPayload);
      const row = await prisma.payment.update({
        where: { txId: key },
        data: { status: 'SETTLED', settledAt: new Date(), payer: result.payer ?? undefined, error: null },
      });
      await promoters.get(row.refType as RefType)?.(row.refId, result.transaction);
    })
    .onSettleFailure(async ({ paymentPayload, error }) => {
      const key = paymentKey(paymentPayload);
      const row = await prisma.payment.updateMany({ where: { txId: key }, data: { status: 'FAILED', error: String(error?.message ?? error).slice(0, 500) } });
      if (row.count) {
        const p = await prisma.payment.findUnique({ where: { txId: key } });
        if (p) await failers.get(p.refType as RefType)?.(p.refId, '');
      }
    });
}

const ACCOUNT = '^0\\.0\\.\\d{1,10}$';
const envelope = (data: Record<string, unknown>) => ({ example: { success: true, error: null, data } });

/** One catalog for the x402 routes, the Bazaar declarations and the UCP profile. Schemas mirror the route zod bodies. */
export const paidCatalog = (base: string) => [
  {
    route: 'POST /audit',
    path: '/audit',
    price: PRICES.audit,
    payTo: AUDITOR.id,
    description: 'Forensic audit of a Hedera agent account: books tied to the ledger, related-party revenue, published opinion',
    serviceName: 'Fiduciary Audit',
    tags: ['audit', 'hedera', 'agents', 'accounting'],
    discovery: {
      bodyType: 'json',
      input: { accountId: '0.0.1234' },
      inputSchema: {
        type: 'object',
        properties: {
          accountId: { type: 'string', pattern: '^0\\.0\\.(0|[1-9]\\d{0,18})$', description: 'Hedera account id of the agent' },
          agentId: { type: 'string', pattern: '^(0|[1-9]\\d{0,76})$', description: 'ERC-8004 agent id' },
          ledgerTopicId: { type: 'string', pattern: '^0\\.0\\.(0|[1-9]\\d{0,18})$', description: 'HCS topic with the agent ledger' },
          endpointUrl: { type: 'string', pattern: '^https://', maxLength: 2048, description: 'x402 endpoint to test-buy' },
        },
        required: ['accountId'],
        additionalProperties: false,
      },
      output: envelope({ auditId: 'cmx0000000000000000000000', status: 'queued', opinionUrl: `${base}/audit/cmx0000000000000000000000` }),
    },
  },
  {
    route: 'POST /premortem',
    path: '/premortem',
    price: PRICES.premortem,
    payTo: AUDITOR.id,
    description: 'Runway, prepaid liabilities and payables for a Hedera agent, from its HCS ledger or else its trailing on-chain flows',
    serviceName: 'Fiduciary Premortem',
    tags: ['runway', 'solvency', 'hedera', 'agents'],
    discovery: {
      bodyType: 'json',
      input: { accountId: '0.0.1234', ledgerTopicId: '0.0.5678' },
      inputSchema: {
        type: 'object',
        properties: {
          accountId: { type: 'string', pattern: ACCOUNT, description: 'Hedera account id of the agent' },
          ledgerTopicId: { type: 'string', pattern: ACCOUNT, description: 'HCS topic with fiduciary.ledger/1 entries; omitted means enrolled topic or on-chain basis' },
        },
        required: ['accountId'],
      },
      output: envelope({
        premortemId: 'pm_00000000-0000-0000-0000-000000000000', accountId: '0.0.1234', basis: 'LEDGER', asset: 'USDC', runwayHours: 36.5,
        prepaidLiability: '400000', payables: '0', cash: '1250000', freeCash: '850000', risk: 'LOW', ledgerTopicId: '0.0.5678', customers: 3,
        lastHeartbeatTs: null, petitionFiled: false, issues: [],
      }),
    },
  },
  {
    route: 'POST /chapter/enroll',
    path: '/chapter/enroll',
    price: PRICES.enroll,
    payTo: TRUSTEE.id,
    description: 'Enroll an agent in Chapter, the living will that winds it down fairly if it fails',
    serviceName: 'Fiduciary Chapter',
    tags: ['insolvency', 'living-will', 'hedera', 'agents'],
    discovery: {
      bodyType: 'json',
      input: { accountId: '0.0.1234', agentId: '42', hbarAllowanceTinybars: '0', usdcAllowanceAtomic: '5000000', ledgerTopicId: '0.0.5678' },
      inputSchema: {
        type: 'object',
        properties: {
          accountId: { type: 'string', pattern: ACCOUNT, description: 'Hedera account id of the agent' },
          agentId: { type: 'string', pattern: '^\\d{1,30}$', description: 'ERC-8004 agent id owned by the account' },
          hbarAllowanceTinybars: { type: 'string', pattern: '^\\d{1,20}$', description: 'HBAR allowance granted to the trustee' },
          usdcAllowanceAtomic: { type: 'string', pattern: '^\\d{1,20}$', description: 'USDC allowance granted to the trustee (6 dp); one allowance must be positive' },
          ledgerTopicId: { type: 'string', pattern: ACCOUNT, description: 'HCS topic with the agent ledger' },
        },
        required: ['accountId', 'agentId', 'hbarAllowanceTinybars', 'usdcAllowanceAtomic', 'ledgerTopicId'],
      },
      output: envelope({ enrollmentId: 'cmx0000000000000000000000', status: 'PENDING_PAYMENT', heartbeatTopicId: '0.0.5678', heartbeatEverySec: 600 }),
    },
  },
  {
    route: 'POST /chapter/cases/:caseId/claims',
    path: '/chapter/cases/:caseId/claims',
    price: PRICES.claim,
    payTo: TRUSTEE.id,
    description: 'File a creditor claim in an open Chapter case',
    serviceName: 'Fiduciary Claims',
    tags: ['insolvency', 'claims', 'hedera', 'agents'],
    discovery: {
      bodyType: 'json',
      pathParams: { caseId: 'cmx0000000000000000000000' },
      pathParamsSchema: { properties: { caseId: { type: 'string', minLength: 1, maxLength: 40, description: 'Open Chapter case id' } }, required: ['caseId'] },
      input: { amount: '1500000', evidenceTxIds: ['0.0.1234@1796300000.000000000'] },
      inputSchema: {
        type: 'object',
        properties: {
          amount: { type: 'string', pattern: '^\\d{1,30}$', description: 'Claimed amount, atomic units of the case asset, positive' },
          evidenceTxIds: { type: 'array', items: { type: 'string', maxLength: 80 }, maxItems: 10, description: 'Hedera transaction ids backing the claim' },
          note: { type: 'string', maxLength: 500 },
        },
        required: ['amount', 'evidenceTxIds'],
      },
      output: envelope({ claimId: 'cmx0000000000000000000000', status: 'PENDING_PAYMENT', asset: 'USDC' }),
    },
  },
] as const satisfies readonly {
  route: string;
  path: string;
  price: (typeof PRICES)[keyof typeof PRICES];
  payTo: string;
  description: string;
  serviceName: string;
  tags: readonly string[];
  discovery: DeclareBodyDiscoveryExtensionConfig;
}[];

/** x402 route config. Bazaar extensions only for a real https host: a settled call lists the URL publicly. */
export function paidRoutesConfig(publicUrl: string) {
  const base = publicUrl.replace(/\/$/, '');
  const listable = base.startsWith('https://');
  return Object.fromEntries(
    paidCatalog(base).map((r) => [
      r.route,
      {
        accepts: accepts(r.price.usd, r.price.cents, r.payTo),
        // Param routes get no fixed resource; the middleware uses the request URL.
        ...(!r.path.includes(':') && { resource: `${base}${r.path}` }),
        description: r.description,
        mimeType: 'application/json',
        serviceName: r.serviceName,
        tags: [...r.tags],
        extensions: listable ? declareDiscoveryExtension(structuredClone(r.discovery) as DeclareBodyDiscoveryExtensionConfig) : undefined,
      },
    ]),
  );
}

/** Must run after CORS and the paid-route limiter so their instance hooks fire first. */
export function registerPaidRoutes(app: FastifyInstance) {
  paymentMiddleware(app, paidRoutesConfig(env.PUBLIC_URL), buildResourceServer());
}

export { USDC_TOKEN_ID };
