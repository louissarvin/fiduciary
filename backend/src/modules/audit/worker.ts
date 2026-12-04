import cron, { type ScheduledTask } from 'node-cron';
import type { FastifyBaseLogger } from 'fastify';
import { prisma, Prisma } from '../../lib/prisma.ts';
import { cronLogger } from '../../workers/cronLogger.ts';
import { AuditInputError } from './books.ts';
import { runAudit } from './pipeline.ts';
import { bookFeedbackFee, bookPublishFee } from './publish.ts';

const CONCURRENCY = 2;
const LEASE_SEC = 600;
const MAX_ATTEMPTS = 3;

// "lockedAt" is timestamp without time zone holding UTC (as Prisma writes it); bare now() would be session-local (Asia/Jakarta here).
const UTC_NOW = Prisma.sql`(now() AT TIME ZONE 'UTC')`;

/** Leases up to `n` audits; a crashed run is reclaimed once its lease expires. */
export const claimAudits = (n: number, leaseSec = LEASE_SEC) => prisma.$queryRaw<{ id: string }[]>`
  UPDATE "Audit" SET status = 'running', "lockedAt" = ${UTC_NOW}, attempts = attempts + 1
  WHERE id IN (
    SELECT id FROM "Audit"
    WHERE (status = 'queued' OR (status = 'running' AND "lockedAt" < ${UTC_NOW} - make_interval(secs => ${leaseSec})))
      AND attempts < ${MAX_ATTEMPTS}
    ORDER BY "createdAt" FOR UPDATE SKIP LOCKED LIMIT ${n}
  ) RETURNING id`;

let active = 0;

async function execute(id: string, log: FastifyBaseLogger) {
  try {
    await runAudit(id, log);
  } catch (err) {
    const row = await prisma.audit.findUnique({ where: { id }, select: { attempts: true } });
    const final = err instanceof AuditInputError || (row?.attempts ?? MAX_ATTEMPTS) >= MAX_ATTEMPTS;
    log.error({ err, auditId: id, final }, 'audit failed');
    await prisma.audit.update({
      where: { id },
      data: { status: final ? 'failed' : 'queued', lastError: ((err as Error).message ?? String(err)).slice(0, 500), lockedAt: null },
    });
  }
}

/**
 * Single-flight runner: a call during a run queues exactly one more pass instead of overlapping, so two
 * ticks never both read the free slot count and over-claim.
 */
export function singleFlight(run: () => Promise<void>) {
  let current: Promise<void> | null = null;
  let rerun = false;
  return (): Promise<void> => {
    if (current) {
      rerun = true;
      return current;
    }
    current = (async () => {
      do {
        rerun = false;
        await run();
      } while (rerun);
    })().finally(() => (current = null));
    return current;
  };
}

let kick: (() => void) | null = null;

/** Starts a queue pass now instead of at the next 5 s tick; a no-op when workers are not running. */
export const kickAuditQueue = () => kick?.();

// Room for bookPublishFee's mirror polling (up to 12 s) plus the LEDGER publish before the sweep steps in.
const SWEEP_GRACE_SEC = 120;
const SWEEP_LIMIT = 5;

/** Done audits from the last day whose opinion or feedback fee never reached the ledger (crash, mirror lag). */
export const unbookedFees = () => prisma.$queryRaw<{ id: string; agentId: string | null; opinionTx: string | null; feedbackTx: string | null }[]>`
  SELECT * FROM (
    SELECT a.id, a."agentId",
      CASE WHEN a."opinionTxId" IS NOT NULL AND NOT EXISTS (SELECT 1 FROM "LedgerEntry" l WHERE l."txId" = a."opinionTxId") THEN a."opinionTxId" END AS "opinionTx",
      CASE WHEN a."feedbackTx" IS NOT NULL AND NOT EXISTS (SELECT 1 FROM "LedgerEntry" l WHERE l."txId" = a."feedbackTx") THEN a."feedbackTx" END AS "feedbackTx"
    FROM "Audit" a
    WHERE a.status = 'done'
      AND a."finishedAt" < ${UTC_NOW} - make_interval(secs => ${SWEEP_GRACE_SEC})
      AND a."finishedAt" > ${UTC_NOW} - make_interval(hours => 24)
  ) t
  WHERE "opinionTx" IS NOT NULL OR "feedbackTx" IS NOT NULL
  ORDER BY id LIMIT ${SWEEP_LIMIT}`;

// bookEntry is idempotent on txId, so a booking racing the pipeline's own cannot double-book.
async function sweepFees(log: FastifyBaseLogger) {
  for (const r of await unbookedFees()) {
    if (r.opinionTx) await bookPublishFee(r.opinionTx, r.id).catch((err: unknown) => log.warn({ err, auditId: r.id }, 'opinion fee sweep failed'));
    if (r.feedbackTx) await bookFeedbackFee(r.feedbackTx, r.agentId ?? 'unknown').catch((err: unknown) => log.warn({ err, auditId: r.id }, 'feedback fee sweep failed'));
  }
}

async function tick(log: FastifyBaseLogger) {
  // Leases that expired on their last attempt will never be claimed again.
  await prisma.audit.updateMany({
    where: { status: 'running', attempts: { gte: MAX_ATTEMPTS }, lockedAt: { lt: new Date(Date.now() - LEASE_SEC * 1000) } },
    data: { status: 'failed', lastError: 'lease expired on the last attempt' },
  });
  const slots = CONCURRENCY - active;
  if (slots <= 0) return;
  for (const { id } of await claimAudits(slots)) {
    active++;
    void execute(id, log)
      .catch((err: unknown) => log.error({ err, auditId: id }, 'audit status update failed'))
      .finally(() => active--);
  }
}

export function startAuditWorkers(log: FastifyBaseLogger): Pick<ScheduledTask, 'destroy'>[] {
  const queue = singleFlight(() => tick(log));
  kick = () => void queue().catch((err: unknown) => log.error({ err }, 'audit queue kick failed'));
  const opts = (name: string) => ({ name, noOverlap: true, timezone: 'UTC', logger: cronLogger(log) });
  return [
    cron.schedule('*/5 * * * * *', queue, opts('auditQueue')),
    cron.schedule('20 */2 * * * *', () => sweepFees(log), opts('auditFees')),
    { destroy: () => void (kick = null) },
  ];
}
