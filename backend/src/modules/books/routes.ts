import type { FastifyBaseLogger, FastifyPluginAsync } from 'fastify';
import { env } from '../../config/main-config.ts';
import { prisma } from '../../lib/prisma.ts';
import { AUDITOR, TRUSTEE } from '../../lib/hedera/operators.ts';
import { ok } from '../../utils/errorHandler.ts';
import { profitAndLoss, revenueByCounterparty } from './ledger.ts';
import { impactSnapshot } from './impact.ts';
import { latestSelfAudit } from './selfAudit.ts';
import { SELF_PREFIX } from '../audit/constants.ts';
import { AUDIT_LIST_CAP, auditLists, counterpartyView, demoAccounts } from './audits.ts';

async function loadBooks(log: FastifyBaseLogger) {
  const demoP = demoAccounts();
  const [pnl, demo, byCounterparty, audits, selfAudits, accountsCreated, cases, closes, feedback, selfAudit, lists] = await Promise.all([
    profitAndLoss(),
    demoP,
    revenueByCounterparty(),
    prisma.audit.count({ where: { status: 'done' } }),
    prisma.audit.count({ where: { status: 'done', feeTxId: { startsWith: SELF_PREFIX } } }),
    prisma.case.count({ where: { estateAccount: { not: null } } }),
    prisma.case.count(),
    prisma.case.count({ where: { closeTxId: { not: null } } }),
    prisma.audit.count({ where: { feedbackTx: { not: null } } }),
    latestSelfAudit(),
    demoP.then((d) => auditLists(AUDIT_LIST_CAP, d)),
  ]);
  const impact = impactSnapshot(log);
  const estates = await prisma.case.findMany({
    where: { estateAccount: { in: byCounterparty.map((r) => r.account) } },
    select: { estateAccount: true, account: true },
  });
  const estateDebtor = new Map(estates.map((e) => [e.estateAccount!, e.account]));
  return {
    accounts: { auditor: AUDITOR.id, trustee: TRUSTEE.id },
    ledgerTopicId: env.HCS_LEDGER_TOPIC_ID ?? null,
    pnl: { ...pnl, byCounterparty: counterpartyView(byCounterparty, demo, estateDebtor) },
    network: {
      auditsPublished: audits,
      accountsCreated,
      cases,
      batchCloses: closes,
      // Published audits of agents unrelated to us: no self-audits, no demo agent as auditee or payer.
      externalAudits: lists.externalPublished,
      demoAudits: lists.demo.total,
      selfAudits,
      estatesCreated: accountsCreated,
      erc8004Feedback: feedback,
      // Mirror-derived, refreshed every 10 minutes; null until the first refresh lands.
      accountsTouched: impact?.accountsTouched ?? null,
      transactionsCaused: impact?.transactionsCaused ?? null,
      hcs: impact?.hcs ?? null,
      hcsMessagesPublished: impact?.hcsMessagesPublished ?? null,
      impactAsOf: impact?.asOf ?? null,
    },
    selfAudit,
    audits: { external: lists.external, demo: lists.demo, demoAccounts: lists.demoAccounts, cap: AUDIT_LIST_CAP },
  };
}

export type BooksView = Awaited<ReturnType<typeof loadBooks>>;

export const BOOKS_TTL_MS = 30_000;

/** Public and polled: one load per TTL no matter how many callers; concurrent callers share the in-flight load. */
export function cachedView<T>(load: (log: FastifyBaseLogger) => Promise<T>, ttlMs: number) {
  let hit: { value: T; at: number } | null = null;
  let inflight: Promise<T> | null = null;
  return (log: FastifyBaseLogger): Promise<T> => {
    if (hit && Date.now() - hit.at < ttlMs) return Promise.resolve(hit.value);
    inflight ??= load(log)
      .then((value) => ((hit = { value, at: Date.now() }), value))
      .finally(() => (inflight = null));
    return inflight;
  };
}

export const booksRoutes: FastifyPluginAsync<{ load?: (log: FastifyBaseLogger) => Promise<BooksView>; ttlMs?: number }> = async (app, opts) => {
  const load = cachedView(opts.load ?? loadBooks, opts.ttlMs ?? BOOKS_TTL_MS);
  app.get('/books', async (req, reply) => ok(reply, await load(req.log)));
};
