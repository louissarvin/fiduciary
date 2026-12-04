import cron from 'node-cron';
import type { FastifyBaseLogger } from 'fastify';
import { prisma } from '../../lib/prisma.ts';
import { cronLogger } from '../../workers/cronLogger.ts';
import { advanceCase, CHAPTER_ACTIVE } from './cases.ts';
import { evaluateEnrollment, noteTriggerTick, scanHeartbeats } from './watch.ts';
import { scanConsents } from './consents.ts';
import { errMsg, withLock } from './lock.ts';
import { WATCHED } from './claims.ts';

/** Pages by id across ticks: rows that stay eligible (healthy enrollments, stuck cases) cannot starve those past the cap. */
export function rotating<T extends { id: string }>(take: number, fetch: (after: string | undefined, take: number) => Promise<T[]>) {
  let after: string | undefined;
  return async () => {
    let rows = await fetch(after, take);
    if (!rows.length && after) rows = await fetch(undefined, take);
    after = rows.length === take ? rows[rows.length - 1]!.id : undefined;
    return rows;
  };
}

const nextEnrollments = rotating(200, (after, take) =>
  prisma.enrollment.findMany({ where: { status: { in: [...WATCHED] }, ...(after && { id: { gt: after } }) }, orderBy: { id: 'asc' }, take }),
);
const nextCases = rotating(50, (after, take) =>
  prisma.case.findMany({ where: { status: { in: [...CHAPTER_ACTIVE] }, ...(after && { id: { gt: after } }) }, orderBy: { id: 'asc' }, select: { id: true }, take }),
);

/** Heartbeats and triggers. A case opened here is advanced at once so a revocation race is short. */
async function triggerTick(log: FastifyBaseLogger) {
  await noteTriggerTick().catch((e: unknown) => log.error({ err: errMsg(e) }, 'chapter tick bookkeeping failed'));
  await scanHeartbeats(log).catch((e: unknown) => log.error({ err: errMsg(e) }, 'chapter heartbeat scan failed'));
  await scanConsents(log).catch((e: unknown) => log.error({ err: errMsg(e) }, 'chapter consent scan failed'));
  const active = await nextEnrollments();
  for (const e of active) {
    try {
      const r = await withLock(`enrollment:${e.id}`, () => evaluateEnrollment(e, log));
      if (r?.caseId) await advanceCase(r.caseId, log);
    } catch (err) {
      log.error({ enrollment: e.id, err: errMsg(err) }, 'chapter trigger evaluation failed');
    }
  }
}

/** Opens estates, pulls turnover, closes claims windows, rules, decides. */
async function docketTick(log: FastifyBaseLogger) {
  const cases = await nextCases();
  for (const c of cases) await advanceCase(c.id, log);
}

export function startChapterWorkers(log: FastifyBaseLogger) {
  const opts = (name: string) => ({ name, noOverlap: true, timezone: 'UTC', logger: cronLogger(log) });
  return [
    cron.schedule('0 * * * * *', () => triggerTick(log), opts('chapter-triggers')),
    cron.schedule('*/30 * * * * *', () => docketTick(log), opts('chapter-docket')),
  ];
}
