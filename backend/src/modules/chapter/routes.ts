import type { FastifyPluginAsync, FastifyReply, FastifyRequest } from 'fastify';
import type { ZodTypeProvider } from 'fastify-type-provider-zod';
import { z } from 'zod';
import { env } from '../../config/main-config.ts';
import { prisma, Prisma } from '../../lib/prisma.ts';
import { paidContext, recordPayment } from '../../lib/x402/server.ts';
import { toMirrorTxId } from '../../lib/hedera/ids.ts';
import { adminAuth } from '../../middlewares/authMiddleware.ts';
import { fail, ok } from '../../utils/errorHandler.ts';
import { keyedCache } from '../../utils/keyedCache.ts';
import { checkEnrollment } from './enroll.ts';
import { advanceCase } from './cases.ts';
import { evaluateEnrollment, NOTICE_GRACE_SEC } from './watch.ts';
import { withLock } from './lock.ts';
import { LIVE_ENROLLMENT, retrySerializable, WATCHED } from './claims.ts';
import { DETAIL_CAP, newestCapped, publicCase, publicEnrollment } from './view.ts';
import { AccountId, CaseId, CaseIdParams, ClaimBody, EnrollBody } from './schemas.ts';
import './settle.ts';

// Enrollment id or agent account.
const EnrollmentRef = z.object({ id: z.string().min(1).max(40) });
const MAX_CLAIMS_PER_CLAIMANT = 5;
const CASE_CACHE_TTL_MS = 3_000;
const CASE_CACHE_MAX = 200;

const CLAIMS_ROUTE = '/chapter/cases/:caseId/claims';

type ClaimWindow = { status: string; claimsCloseAt: Date | null };
const claimsOpen = (k: ClaimWindow) => k.status === 'CLAIMS' && !!k.claimsCloseAt && k.claimsCloseAt.getTime() > Date.now();
const claimsClosed = (reply: FastifyReply, k: ClaimWindow) => fail(reply, 422, 'CLAIMS_CLOSED', 'This case is not accepting claims', { status: k.status, claimsCloseAt: k.claimsCloseAt });
const findWindow = (id: string): Promise<ClaimWindow | null> => prisma.case.findUnique({ where: { id }, select: { status: true, claimsCloseAt: true } });

/** Root onRequest hook ahead of x402: an unknown or closed case is refused before the buyer is asked to sign. */
export const claimWindowGate = (find = findWindow) => async (req: FastifyRequest, reply: FastifyReply) => {
  if (req.method !== 'POST' || req.routeOptions.url !== CLAIMS_ROUTE) return;
  const id = CaseId.safeParse((req.params as { caseId?: unknown }).caseId);
  const k = id.success ? await find(id.data) : null;
  if (!k) return fail(reply, 404, 'NOT_FOUND', 'Case not found');
  if (!claimsOpen(k)) return claimsClosed(reply, k);
};

const json = <T>(v: T): T => JSON.parse(JSON.stringify(v, (_k, x) => (typeof x === 'bigint' ? x.toString() : x)));

export const chapterRoutes: FastifyPluginAsync = async (base) => {
  const app = base.withTypeProvider<ZodTypeProvider>();

  // Paid ($0.25). Any 4xx cancels settlement, so failed checks cost the agent nothing.
  app.post('/enroll', { schema: { body: EnrollBody } }, async (req, reply) => {
    const p = paidContext(req);
    if (!p) return fail(reply, 400, 'PAYMENT_UNREADABLE', 'Payment payload could not be decoded');
    const b = req.body;

    const existing = await prisma.enrollment.findUnique({ where: { account: b.accountId } });
    if (existing && ['ACTIVE', 'NOTICE', 'IN_CASE'].includes(existing.status)) {
      return fail(reply, 422, 'ALREADY_ENROLLED', `Account ${b.accountId} is already enrolled`, { enrollmentId: existing.id, status: existing.status });
    }

    const taken = await prisma.enrollment.findFirst({ where: { agentId: b.agentId, status: { in: [...LIVE_ENROLLMENT] }, account: { not: b.accountId } }, select: { id: true } });
    if (taken) return fail(reply, 409, 'AGENT_ALREADY_ENROLLED', `ERC-8004 agent ${b.agentId} is already enrolled for another account`);

    const check = await checkEnrollment({ payer: p.payer, ...b }, req.log);
    if (!check.ok) return fail(reply, 422, 'ENROLLMENT_CHECKS_FAILED', 'Enrollment checks failed', { reasons: check.reasons, checks: check.checks });

    const data = {
      agentId: b.agentId,
      owner: check.owner!,
      ownerAccount: check.ownerAccount,
      ledgerTopicId: b.ledgerTopicId,
      hbarAllowance: b.hbarAllowanceTinybars,
      usdcAllowance: b.usdcAllowanceAtomic,
      feeTxId: toMirrorTxId(p.txId) ?? p.txId,
      status: 'PENDING_PAYMENT',
    };
    let row;
    try {
      row = existing
        ? await prisma.enrollment.update({ where: { id: existing.id }, data })
        : await prisma.enrollment.create({ data: { account: b.accountId, ...data } });
    } catch (e) {
      // Partial unique index on live agentId, or a concurrent enroll of the same account.
      if (e instanceof Prisma.PrismaClientKnownRequestError && e.code === 'P2002') return fail(reply, 409, 'AGENT_ALREADY_ENROLLED', `ERC-8004 agent ${b.agentId} or account ${b.accountId} is already enrolled`);
      throw e;
    }
    await recordPayment('POST /chapter/enroll', p, 'ENROLLMENT', row.id);
    req.log.info({ enrollmentId: row.id, account: b.accountId, agentId: b.agentId, binding: check.binding }, 'chapter enrollment pending settlement');
    return ok(reply, { enrollmentId: row.id, status: row.status, heartbeatTopicId: env.HCS_HEARTBEATS_TOPIC_ID ?? null, heartbeatEverySec: env.HEARTBEAT_EVERY_SEC });
  });

  app.get('/enrollments/:account', { schema: { params: z.object({ account: AccountId }) } }, async (req, reply) => {
    const e = await prisma.enrollment.findUnique({ where: { account: req.params.account } });
    if (!e) return fail(reply, 404, 'NOT_FOUND', 'Enrollment not found');
    const cases = await prisma.case.findMany({ where: { enrollmentId: e.id }, select: { id: true, status: true, trigger: true, createdAt: true }, orderBy: { createdAt: 'desc' }, take: 10 });
    return ok(reply, json({ ...publicEnrollment(e, NOTICE_GRACE_SEC), cases }));
  });

  // Paid ($0.02). The claimant is whoever paid; the debtor cannot claim against itself.
  app.post('/cases/:caseId/claims', { schema: { params: z.object({ caseId: CaseId }), body: ClaimBody } }, async (req, reply) => {
    const p = paidContext(req);
    if (!p) return fail(reply, 400, 'PAYMENT_UNREADABLE', 'Payment payload could not be decoded');
    const k = await prisma.case.findUnique({ where: { id: req.params.caseId } });
    if (!k) return fail(reply, 404, 'NOT_FOUND', 'Case not found');
    if (!claimsOpen(k)) return claimsClosed(reply, k);
    if (p.payer === k.account) return fail(reply, 422, 'DEBTOR_CANNOT_CLAIM', 'The debtor cannot file a claim against its own estate');

    const evidence = req.body.evidenceTxIds.map((t) => toMirrorTxId(t));
    const bad = req.body.evidenceTxIds.filter((_t, i) => !evidence[i]);
    if (bad.length) return fail(reply, 422, 'BAD_EVIDENCE', 'Evidence must be Hedera transaction ids', { invalid: bad });

    const asset = (k.turnover as { ledgerAsset?: string } | null)?.ledgerAsset ?? 'USDC';
    const data = { caseId: k.id, claimant: p.payer, source: 'FILED', amountAtomic: req.body.amount, asset, evidence: { txIds: [...new Set(evidence as string[])] }, note: req.body.note ?? null, feeTxId: toMirrorTxId(p.txId) ?? p.txId, status: 'PENDING_PAYMENT' };
    // Serializable count-then-insert: concurrent filings cannot both pass the per-claimant limit.
    const c = await retrySerializable(() =>
      prisma.$transaction(
        async (tx) => {
          const filed = await tx.claim.count({ where: { caseId: k.id, claimant: p.payer, source: 'FILED', status: { notIn: ['PAYMENT_FAILED'] } } });
          return filed >= MAX_CLAIMS_PER_CLAIMANT ? null : tx.claim.create({ data });
        },
        { isolationLevel: Prisma.TransactionIsolationLevel.Serializable },
      ),
    ).catch((e: unknown) => {
      if (e instanceof Prisma.PrismaClientKnownRequestError && e.code === 'P2002') return 'DUPLICATE' as const;
      throw e;
    });
    if (c === 'DUPLICATE') return fail(reply, 409, 'PAYMENT_ALREADY_USED', 'This payment was already used');
    if (!c) return fail(reply, 422, 'TOO_MANY_CLAIMS', `At most ${MAX_CLAIMS_PER_CLAIMANT} claims per claimant`);
    await recordPayment('POST /chapter/cases/:caseId/claims', p, 'CLAIM', c.id);
    req.log.info({ caseId: k.id, claimId: c.id, claimant: p.payer }, 'chapter claim pending settlement');
    return ok(reply, { claimId: c.id, status: c.status, asset });
  });

  app.get('/cases', { schema: { querystring: z.object({ status: z.string().max(20).optional(), limit: z.coerce.number().int().min(1).max(50).default(20), cursor: CaseId.optional() }) } }, async (req, reply) => {
    const { status, limit, cursor } = req.query;
    const rows = await prisma.case.findMany({
      where: status ? { status } : {},
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      take: limit + 1,
      ...(cursor && { cursor: { id: cursor }, skip: 1 }),
      select: { id: true, account: true, agentId: true, trigger: true, status: true, chapter: true, estateAccount: true, claimsCloseAt: true, createdAt: true, updatedAt: true },
    });
    const more = rows.length > limit;
    const page = more ? rows.slice(0, limit) : rows;
    return ok(reply, json({ cases: page, nextCursor: more ? page[page.length - 1]!.id : null }));
  });

  // Public and polled during a case: one 4-query load per id per TTL, shared by concurrent callers.
  const caseView = keyedCache(async (id: string) => {
    const k = await prisma.case.findUnique({
      where: { id },
      include: {
        claims: { where: { status: { notIn: ['PENDING_PAYMENT', 'PAYMENT_FAILED'] } }, orderBy: [{ docketSeq: 'desc' }, { createdAt: 'desc' }], take: DETAIL_CAP + 1 },
        events: { orderBy: { createdAt: 'desc' }, take: DETAIL_CAP + 1 },
        payouts: true,
      },
    });
    if (!k) return null;
    const claims = newestCapped(k.claims);
    const events = newestCapped(k.events);
    return json({
      ...publicCase({ ...k, claims: claims.rows, events: events.rows }),
      truncated: { claims: claims.truncated, events: events.truncated },
      docketTopicId: env.HCS_DOCKETS_TOPIC_ID ?? null,
    });
  }, { max: CASE_CACHE_MAX, ttlMs: CASE_CACHE_TTL_MS, keep: (v) => v !== null });

  app.get('/cases/:id', { schema: { params: CaseIdParams } }, async (req, reply) => {
    const v = await caseView(req.params.id);
    if (!v) return fail(reply, 404, 'NOT_FOUND', 'Case not found');
    return ok(reply, v);
  });

  // Admin: close the window now, rule everything, decide. Demo pacing and stuck MANUAL claims.
  app.post('/cases/:id/decide', { preHandler: [adminAuth], schema: { params: CaseIdParams } }, async (req, reply) => {
    const k = await prisma.case.findUnique({ where: { id: req.params.id }, select: { status: true } });
    if (!k) return fail(reply, 404, 'NOT_FOUND', 'Case not found');
    try {
      const r = await advanceCase(req.params.id, req.log, true);
      if (!r) return fail(reply, 409, 'CASE_BUSY', 'Case is being processed; retry shortly');
      return ok(reply, r);
    } catch (e) {
      req.log.error({ err: e, caseId: req.params.id }, 'forced decide failed');
      return fail(reply, 502, 'DECIDE_FAILED', 'Could not complete rulings and decision; see server logs');
    }
  });

  // Admin: run trigger evaluation now. :id is an enrollment id or the agent account.
  app.post('/cases/:id/petition-check', { preHandler: [adminAuth], schema: { params: EnrollmentRef } }, async (req, reply) => {
    const e = await prisma.enrollment.findFirst({ where: { OR: [{ id: req.params.id }, { account: req.params.id }] } });
    if (!e) return fail(reply, 404, 'NOT_FOUND', 'Enrollment not found');
    if (!(WATCHED as readonly string[]).includes(e.status)) return fail(reply, 409, 'NOT_ACTIVE', `Enrollment is ${e.status}`);
    const r = await withLock(`enrollment:${e.id}`, () => evaluateEnrollment(e, req.log));
    if (!r) return fail(reply, 409, 'BUSY', 'Evaluation already running');
    if (r.caseId) await advanceCase(r.caseId, req.log);
    return ok(reply, json(r));
  });
};
