import cron from 'node-cron';
import type { FastifyBaseLogger } from 'fastify';
import { prisma } from '../lib/prisma.ts';
import { ERROR_LOG_CLEANUP_INTERVAL, ERROR_LOG_MAX_RECORDS } from '../config/main-config.ts';
import { cronLogger } from './cronLogger.ts';

export function startErrorLogCleanupWorker(log: FastifyBaseLogger) {
  return cron.schedule(
    ERROR_LOG_CLEANUP_INTERVAL,
    async () => {
      const count = await prisma.errorLog.count();
      if (count <= ERROR_LOG_MAX_RECORDS) return;
      const old = await prisma.errorLog.findMany({ orderBy: { createdAt: 'asc' }, take: count - ERROR_LOG_MAX_RECORDS, select: { id: true } });
      await prisma.errorLog.deleteMany({ where: { id: { in: old.map((r) => r.id) } } });
      log.info({ deleted: old.length }, 'error log cleanup');
    },
    { name: 'errorLogCleanup', noOverlap: true, timezone: 'UTC', logger: cronLogger(log) },
  );
}
