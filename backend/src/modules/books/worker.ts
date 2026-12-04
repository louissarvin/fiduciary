import cron from 'node-cron';
import type { FastifyBaseLogger } from 'fastify';
import { prisma } from '../../lib/prisma.ts';
import { cronLogger } from '../../workers/cronLogger.ts';
import { publishEntry } from './ledger.ts';
import { refreshImpact } from './impact.ts';
import { runSelfAudit } from './selfAudit.ts';

const RETRY_AFTER_MS = 120_000;

/** LEDGER publish retries, network impact cache, daily self-audit. One handle so the workers index stays unchanged. */
export function startBooksWorker(log: FastifyBaseLogger) {
  const opts = (name: string) => ({ name, noOverlap: true, timezone: 'UTC', logger: cronLogger(log) });
  const tasks = [
    cron.schedule(
      '*/5 * * * *',
      async () => {
        // Skip rows bookEntry may still be publishing: retrying those double-posts to LEDGER (seen live, seq 90/91).
        const pending = await prisma.ledgerEntry.findMany({ where: { hcsSeq: null, createdAt: { lt: new Date(Date.now() - RETRY_AFTER_MS) } }, orderBy: { createdAt: 'asc' }, take: 20 });
        for (const r of pending) await publishEntry(r.id).catch((err: unknown) => log.warn({ err, id: r.id }, 'ledger publish retry failed'));
      },
      opts('books'),
    ),
    cron.schedule('*/10 * * * *', () => refreshImpact(log), opts('booksImpact')),
    // Between the 5-minute ledger retries, which move AUDITOR's balance mid tie-out.
    cron.schedule(
      '17 3 * * *',
      async () => log.info({ results: await runSelfAudit(log) }, 'self-audit finished'),
      opts('selfAudit'),
    ),
  ];
  void refreshImpact(log);
  return { destroy: async () => void (await Promise.all(tasks.map((t) => t.destroy()))) };
}
