import type { FastifyBaseLogger } from 'fastify';
import { startErrorLogCleanupWorker } from './errorLogCleanup.ts';
import { startAuditWorkers } from '../modules/audit/worker.ts';
import { startChapterWorkers } from '../modules/chapter/workers.ts';
import { startBooksWorker } from '../modules/books/worker.ts';
import { startSettlementWorkers } from '../modules/settlement/workers.ts';

export function startWorkers(log: FastifyBaseLogger) {
  const tasks = [startErrorLogCleanupWorker(log), ...startAuditWorkers(log), ...startChapterWorkers(log), ...startSettlementWorkers(log), startBooksWorker(log)];
  return async () => {
    await Promise.all(tasks.map((t) => t.destroy()));
  };
}
