import cron from 'node-cron';
import type { FastifyBaseLogger } from 'fastify';
import { prisma, Prisma } from '../../lib/prisma.ts';
import { cronLogger } from '../../workers/cronLogger.ts';
import { errMsg } from '../chapter/lock.ts';
import { rotating } from '../chapter/workers.ts';
import { MAX_CREATE_ATTEMPTS, openAuction, runCreate, tickAuction } from './auction.ts';
import { closeCase, finishClose, MAX_CLOSE_ATTEMPTS } from './close.ts';
import { parseAuction, parseClose } from './state.ts';

const phase = (field: 'auction' | 'closeResult', p: string) => ({ [field]: { path: ['phase'], equals: p } });

// Exhausted rows wait for an admin (the worker would only skip or refuse them); rows without the key are not exhausted.
const createAttemptsLeft: Prisma.CaseWhereInput = {
  OR: [{ auction: { path: ['attempts'], lt: MAX_CREATE_ATTEMPTS } }, { auction: { path: ['attempts'], equals: Prisma.AnyNull } }]
};
// No entry at index MAX-1 means fewer than MAX failed attempts (a NULL closeResult included).
const closeAttemptsLeft: Prisma.CaseWhereInput = { closeResult: { path: ['attempts', String(MAX_CLOSE_ATTEMPTS - 1)], equals: Prisma.AnyNull } };

// Only rows a tick acts on: settled auctions and finished closes would otherwise fill the batch and starve new cases.
export const AUCTIONEER_WHERE: Prisma.CaseWhereInput = {
  OR: [
    { status: 'DECIDED', chapter: '11' },
    { status: 'AUCTION', ...phase('auction', 'CREATING'), AND: [createAttemptsLeft] },
    ...['LIVE', 'SETTLING'].map((p) => ({ status: 'AUCTION', ...phase('auction', p) }))
  ]
};
// CLOSING is always reconciled, even past the attempt cap (an admin retry may be in flight).
export const CLOSER_WHERE: Prisma.CaseWhereInput = {
  OR: [
    { status: 'CLOSING' },
    { status: 'CONSENT', ...closeAttemptsLeft },
    { status: 'DECIDED', chapter: '7', ...closeAttemptsLeft },
    { status: 'AUCTION', ...phase('auction', 'SETTLED'), ...closeAttemptsLeft },
    { status: 'CLOSED', ...phase('closeResult', 'FINALIZING') }
  ]
};

/** `where` past the cursor; with rotating(), rows that stay eligible (a stuck settle, an unanswered consent) cannot starve newer ones. */
export const afterCursor = (where: Prisma.CaseWhereInput, after: string | undefined): Prisma.CaseWhereInput => ({ ...where, ...(after && { id: { gt: after } }) });

const nextAuctions = rotating(20, (after, take) =>
  prisma.case.findMany({ where: afterCursor(AUCTIONEER_WHERE, after), orderBy: { id: 'asc' }, select: { id: true, status: true, auction: true }, take })
);
const nextCloses = rotating(100, (after, take) =>
  prisma.case.findMany({
    where: afterCursor(CLOSER_WHERE, after),
    orderBy: { id: 'asc' },
    select: { id: true, status: true, chapter: true, auction: true, closeResult: true },
    take
  })
);

/** DECIDED chapter 11 -> create auction; live auctions: lens, checkpoint, snapshot; ended: settle. */
async function auctioneerTick(log: FastifyBaseLogger) {
  const cases = await nextAuctions();
  for (const c of cases) {
    try {
      if (c.status === 'DECIDED') {
        if (await openAuction(c.id)) await runCreate(c.id, log);
        continue;
      }
      const s = parseAuction(c.auction);
      if (s?.phase === 'CREATING') {
        if (s.attempts < MAX_CREATE_ATTEMPTS) await runCreate(c.id, log);
      } else if (s?.phase === 'LIVE' || s?.phase === 'SETTLING') {
        await tickAuction(c.id, log);
      }
    } catch (err) {
      log.error({ caseId: c.id, err: errMsg(err) }, 'settlement auctioneer step failed');
    }
  }
}

/** Closes eligible cases (or asks for consent), reconciles CLOSING, finishes docket and books for CLOSED. */
async function closerTick(log: FastifyBaseLogger) {
  const cases = await nextCloses();
  for (const c of cases) {
    try {
      if (c.status === 'CLOSED') {
        if (parseClose(c.closeResult)?.phase === 'FINALIZING') await finishClose(c.id, log);
        continue;
      }
      if (c.status === 'DECIDED' && c.chapter !== '7') continue;
      if (c.status === 'AUCTION' && parseAuction(c.auction)?.phase !== 'SETTLED') continue;
      const r = await closeCase(c.id, log);
      if (r.status !== 'NOT_ELIGIBLE' && r.status !== 'AWAITING_CONSENT') log.info({ caseId: c.id, result: r.status }, 'settlement close tick');
      if (r.status === 'NOT_ELIGIBLE') await prisma.case.updateMany({ where: { id: c.id, lastError: null }, data: { lastError: `CLOSE: ${r.reason}`.slice(0, 300) } });
    } catch (err) {
      await prisma.case.update({ where: { id: c.id }, data: { lastError: `CLOSE: ${errMsg(err)}` } }).catch(() => undefined);
      log.error({ caseId: c.id, err: errMsg(err) }, 'settlement close step failed');
    }
  }
}

export function startSettlementWorkers(log: FastifyBaseLogger) {
  const opts = (name: string) => ({ name, noOverlap: true, timezone: 'UTC', logger: cronLogger(log) });
  return [
    cron.schedule('15 * * * * *', () => auctioneerTick(log), opts('settlement-auctioneer')),
    cron.schedule('45 * * * * *', () => closerTick(log), opts('settlement-closer'))
  ];
}
