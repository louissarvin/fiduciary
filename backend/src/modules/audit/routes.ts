import type { FastifyBaseLogger, FastifyPluginAsync } from 'fastify';
import type { ZodTypeProvider } from 'fastify-type-provider-zod';
import { z } from 'zod';
import { env } from '../../config/main-config.ts';
import { prisma, Prisma } from '../../lib/prisma.ts';
import { getAccount, getTopic } from '../../lib/hedera/mirror.ts';
import { hashscanAccount, hashscanTopicMessage, hashscanTx, toMirrorTxId } from '../../lib/hedera/ids.ts';
import { onSettled, onSettleFailed, paidContext, recordPayment } from '../../lib/x402/server.ts';
import { fail, ok } from '../../utils/errorHandler.ts';
import { keyedCache } from '../../utils/keyedCache.ts';
import { bookFee } from '../chapter/settle.ts';
import { accountNum, auditSource } from './constants.ts';
import type { Books } from './books.ts';
import type { Patterns } from './patterns.ts';
import type { Reconciliation } from './ledger.ts';
import type { TestBuy } from './testBuy.ts';
import { FeedbackBody, clientPrefix, feedbackPrompt, saveFeedback } from './feedback.ts';
import { kickAuditQueue } from './worker.ts';

const NUM = '(?:0|[1-9]\\d{0,18})';
// Testnet shard/realm 0 only; rejects leading zeros and checksums.
const AccountId = z.string().regex(new RegExp(`^0\\.0\\.${NUM}$`));
const AuditBody = z
  .object({
    accountId: AccountId,
    agentId: z.string().regex(/^(0|[1-9]\d{0,76})$/).optional(),
    ledgerTopicId: AccountId.optional(),
    endpointUrl: z.url({ protocol: /^https$/ }).max(2048).optional(),
  })
  .strict();
const AuditParams = z.object({ id: z.string().regex(/^[a-z0-9]{20,32}$/) });
const AccountParams = z.object({ accountId: AccountId });
export const AUDITS_PAGE_MAX = 50;
const AuditsQuery = z
  .object({
    account: AccountId,
    limit: z.coerce.number().int().min(1).max(AUDITS_PAGE_MAX).default(20),
    cursor: z.string().regex(/^\d{1,15}_[a-z0-9]{20,32}$/).optional(),
  })
  .strict();

const base = () => env.PUBLIC_URL.replace(/\/$/, '');
let log: FastifyBaseLogger | null = null;

// Money moved: queue the audit and book the fee. Never throw here; x402 already settled.
onSettled('AUDIT', async (auditId, settledTxId) => {
  const feeTxId = toMirrorTxId(settledTxId) ?? settledTxId;
  const { count } = await prisma.audit.updateMany({ where: { id: auditId, status: 'PENDING_PAYMENT' }, data: { status: 'queued', feeTxId } });
  if (count) kickAuditQueue();
  try {
    await bookFee('AUDIT', auditId, settledTxId, 'AUDIT', `audit ${auditId}`);
  } catch (err) {
    log?.error({ err, auditId }, 'audit revenue booking failed');
  }
});

onSettleFailed('AUDIT', async (auditId) => {
  await prisma.audit.updateMany({ where: { id: auditId, status: 'PENDING_PAYMENT' }, data: { status: 'failed', lastError: 'payment settlement failed' } });
});

type AuditRow = Prisma.AuditGetPayload<object>;
/** The columns present() reads; `books` may be the slim projection from loadView. */
export type AuditView = Omit<AuditRow, 'payer' | 'endpointUrl' | 'attempts' | 'lockedAt' | 'lastError' | 'feedbackFile'>;

// Statuses nothing moves an audit out of, so their public view can be cached for the process lifetime.
const TERMINAL = new Set(['done', 'untied', 'failed']);
const VIEW_CACHE_MAX = 500;

// present() reads only members, tieOut and window from `books` (avg ~74 KB, up to ~240 KB), so the rest never leaves Postgres.
const VIEW_COLUMNS = Prisma.sql`id, account, "agentId", "ledgerTopicId", "feeTxId", status, opinion, figures, findings, hashes, model,
  patterns, reconciliation, "testBuy", "opinionSeq", "opinionTxId", "feedbackTx", "createdAt", "finishedAt",
  CASE WHEN books IS NULL THEN NULL ELSE jsonb_build_object('members', books->'members', 'tieOut', books->'tieOut', 'window', books->'window') END AS books`;

export const loadView = async (id: string): Promise<AuditView | null> =>
  (await prisma.$queryRaw<AuditView[]>`SELECT ${VIEW_COLUMNS} FROM "Audit" WHERE id = ${id}`)[0] ?? null;

const latestOpinion = async (account: string): Promise<AuditView | null> =>
  (
    await prisma.$queryRaw<AuditView[]>`SELECT ${VIEW_COLUMNS} FROM "Audit" WHERE account = ${account} AND status IN ('done', 'untied')
      ORDER BY "finishedAt" DESC NULLS LAST, "createdAt" DESC, id DESC LIMIT 1`
  )[0] ?? null;

// Everything past payment; PENDING_PAYMENT rows are unpaid requests.
const LISTED = ['queued', 'running', 'done', 'untied', 'failed'];

export type AuditListRow = Pick<AuditRow, 'id' | 'account' | 'feeTxId' | 'status' | 'opinion' | 'opinionSeq' | 'opinionTxId' | 'createdAt' | 'finishedAt'>;

/** Newest first, keyset-paged on (createdAt, id). Returns up to limit + 1 rows so the caller can tell if more exist. */
export async function listAudits(account: string, limit: number, cursor?: { at: Date; id: string }): Promise<AuditListRow[]> {
  return prisma.audit.findMany({
    where: {
      account,
      status: { in: LISTED },
      ...(cursor && { OR: [{ createdAt: { lt: cursor.at } }, { createdAt: cursor.at, id: { lt: cursor.id } }] }),
    },
    orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
    take: limit + 1,
    select: { id: true, account: true, feeTxId: true, status: true, opinion: true, opinionSeq: true, opinionTxId: true, createdAt: true, finishedAt: true },
  });
}

const encodeCursor = (r: AuditListRow) => `${r.createdAt.getTime()}_${r.id}`;
const decodeCursor = (c: string) => {
  const [ms, id] = c.split('_') as [string, string];
  return { at: new Date(Number(ms)), id };
};

export function auditsPage(rows: AuditListRow[], limit: number) {
  const topic = env.HCS_OPINIONS_TOPIC_ID;
  const page = rows.slice(0, limit);
  return {
    items: page.map((a) => ({
      id: a.id,
      account: a.account,
      source: auditSource(a.feeTxId),
      status: a.status,
      opinion: a.opinion,
      createdAt: a.createdAt.toISOString(),
      finishedAt: a.finishedAt?.toISOString() ?? null,
      links: {
        self: `${base()}/audit/${a.id}`,
        feeTx: toMirrorTxId(a.feeTxId) ? hashscanTx(a.feeTxId) : null,
        opinionMessage: topic && a.opinionSeq !== null ? hashscanTopicMessage(topic, a.opinionTxId) : null,
      },
    })),
    nextCursor: rows.length > limit ? encodeCursor(page[page.length - 1]!) : null,
  };
}

/** Public view: opinion, figures, evidence summary. Never raw books, payer or internal errors. */
export function present(a: AuditView) {
  const books = a.books as Books | null;
  const pat = a.patterns as Patterns | null;
  const rec = a.reconciliation as Reconciliation | null;
  const tb = a.testBuy as TestBuy | null;
  const topic = env.HCS_OPINIONS_TOPIC_ID;
  return {
    id: a.id,
    account: a.account,
    source: auditSource(a.feeTxId),
    members: books?.members?.map((m) => m.account) ?? null,
    agentId: a.agentId,
    ledgerTopicId: a.ledgerTopicId,
    status: a.status,
    error: a.status === 'failed' ? 'the audit could not be completed' : null,
    opinion: a.opinion,
    figures: a.figures,
    findings: a.findings,
    hashes: a.hashes,
    model: a.model,
    tieOut: books?.tieOut ?? null,
    window: books?.window ?? null,
    payers:
      pat?.payers.map((p) => ({
        account: p.account, payments: p.payments, usdMicro: p.usdMicro, units: p.units, relatedness: p.relatedness, class: p.class,
        evidence: p.evidence, link: hashscanAccount(p.account),
      })) ?? null,
    related: pat?.related ?? null,
    reconciliation: rec && {
      topicId: rec.topicId, entries: rec.entries, counts: rec.counts, salesCoverage: rec.salesCoverage, overstatement: rec.overstatement,
      unrecordedCount: rec.unrecordedCount, topic: rec.topic,
    },
    testBuy: tb && { host: new URL(tb.url).host, status: tb.status, httpStatus: tb.httpStatus, paid: tb.paid, delivered: tb.delivered, latencyMs: tb.latencyMs, reason: tb.reason },
    opinionSeq: a.opinionSeq,
    feedbackTx: a.feedbackTx,
    feedbackPrompt: feedbackPrompt(a.id, a.status === 'done' && !!a.opinion),
    createdAt: a.createdAt.toISOString(),
    finishedAt: a.finishedAt?.toISOString() ?? null,
    links: {
      self: `${base()}/audit/${a.id}`,
      account: hashscanAccount(a.account),
      feeTx: a.status === 'PENDING_PAYMENT' || !toMirrorTxId(a.feeTxId) ? null : hashscanTx(a.feeTxId),
      opinionMessage: topic && a.opinionSeq !== null ? hashscanTopicMessage(topic, a.opinionTxId) : null,
      opinionTx: a.opinionTxId ? hashscanTx(a.opinionTxId) : null,
      feedbackTx: a.feedbackTx ? hashscanTx(a.feedbackTx) : null,
    },
  };
}

export const auditRoutes: FastifyPluginAsync<{
  saveFeedback?: typeof saveFeedback;
  loadView?: typeof loadView;
  latestOpinion?: typeof latestOpinion;
  listAudits?: typeof listAudits;
}> = async (fastify, opts) => {
  const save = opts.saveFeedback ?? saveFeedback;
  const load = opts.loadView ?? loadView;
  const latest = opts.latestOpinion ?? latestOpinion;
  const list = opts.listAudits ?? listAudits;
  const view = keyedCache(async (id: string) => {
    const a = await load(id);
    return a && { status: a.status, body: present(a) };
  }, { max: VIEW_CACHE_MAX, keep: (v) => !!v && TERMINAL.has(v.status) });
  log = fastify.log;
  const app = fastify.withTypeProvider<ZodTypeProvider>();

  app.post('/audit', { schema: { body: AuditBody } }, async (req, reply) => {
    const p = paidContext(req);
    if (!p) return fail(reply, 400, 'PAYMENT_UNREADABLE', 'Payment payload could not be read');
    const body = req.body;
    if (accountNum(body.accountId) < 1000) return fail(reply, 422, 'SYSTEM_ACCOUNT', 'System accounts cannot be audited');
    const acct = await getAccount(body.accountId);
    if (!acct?.created_timestamp || acct.deleted) return fail(reply, 404, 'ACCOUNT_NOT_FOUND', 'Account not found on Hedera testnet');
    if (body.ledgerTopicId && !(await getTopic(body.ledgerTopicId))) return fail(reply, 404, 'TOPIC_NOT_FOUND', 'Ledger topic not found on Hedera testnet');
    let id: string;
    try {
      const audit = await prisma.audit.create({
        data: {
          account: body.accountId, agentId: body.agentId ?? null, ledgerTopicId: body.ledgerTopicId ?? null, endpointUrl: body.endpointUrl ?? null,
          payer: p.payer, feeTxId: toMirrorTxId(p.txId) ?? p.txId, status: 'PENDING_PAYMENT',
        },
      });
      id = audit.id;
      await recordPayment('/audit', p, 'AUDIT', id);
    } catch (e) {
      // Returning >= 400 means the replayed payment is never settled.
      if (e instanceof Prisma.PrismaClientKnownRequestError && e.code === 'P2002') return fail(reply, 409, 'PAYMENT_ALREADY_USED', 'This payment was already used');
      throw e;
    }
    req.log.info({ auditId: id, account: body.accountId, payer: p.payer, asset: p.asset }, 'audit accepted');
    return ok(reply, { auditId: id, status: 'queued', opinionUrl: `${base()}/audit/${id}` }, 202);
  });

  app.get('/audit/:id', { schema: { params: AuditParams } }, async (req, reply) => {
    const v = await view(req.params.id);
    if (!v) return fail(reply, 404, 'AUDIT_NOT_FOUND', 'Audit not found');
    return ok(reply, v.body);
  });

  // Free validation reply; the global POST limiter also applies, so this is the tighter of the two.
  app.post('/audit/:id/feedback', { schema: { params: AuditParams, body: FeedbackBody }, config: { rateLimit: { max: 5, timeWindow: '1 minute', keyGenerator: (r) => `fb:${clientPrefix(r.ip)}` } } }, async (req, reply) => {
    const r = await save(req.params.id, req.ip, req.body);
    switch (r.status) {
      case 'not_found':
        return fail(reply, 404, 'AUDIT_NOT_FOUND', 'Audit not found');
      case 'no_opinion':
        return fail(reply, 409, 'NO_OPINION_YET', 'This audit has no published opinion yet');
      case 'full':
        return fail(reply, 429, 'FEEDBACK_FULL', 'This audit has reached its reply limit');
      case 'unavailable':
        req.log.error({ auditId: req.params.id }, 'AuditFeedback table missing: deploy migration 20261204120000_audit_feedback');
        return fail(reply, 503, 'FEEDBACK_UNAVAILABLE', 'Feedback is temporarily unavailable');
    }
    req.log.info({ auditId: req.params.id, useful: req.body.useful, wouldPay: req.body.wouldPay, status: r.status }, 'audit feedback');
    return ok(reply, { auditId: req.params.id, status: r.status }, r.status === 'saved' ? 201 : 200);
  });

  app.get('/opinion/:accountId', { schema: { params: AccountParams } }, async (req, reply) => {
    const a = await latest(req.params.accountId);
    if (!a) return fail(reply, 404, 'OPINION_NOT_FOUND', 'No published opinion for this account');
    return ok(reply, present(a));
  });

  app.get('/audits', { schema: { querystring: AuditsQuery } }, async (req, reply) => {
    const { account, limit, cursor } = req.query;
    return ok(reply, auditsPage(await list(account, limit, cursor ? decodeCursor(cursor) : undefined), limit));
  });
};
