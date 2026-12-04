import type { FastifyPluginAsync } from 'fastify';
import type { ZodTypeProvider } from 'fastify-type-provider-zod';
import { z } from 'zod';
import { prisma } from '../../lib/prisma.ts';
import { toMirrorTxId } from '../../lib/hedera/ids.ts';
import { adminAuth } from '../../middlewares/authMiddleware.ts';
import { fail, ok } from '../../utils/errorHandler.ts';
import { keyedCache } from '../../utils/keyedCache.ts';
import { errMsg } from '../chapter/lock.ts';
import { CaseIdParams } from '../chapter/schemas.ts';
import { openAuction, resolvedCurrency, runCreate } from './auction.ts';
import { closeCase, dryRun } from './close.ts';
import { profileFor, q96ToUsdMicro, testCurrencyLabel } from './cca-chain.ts';
import { fmtUsdc } from './cca-params.ts';
import { parseAuction, parseClose, publicCode } from './state.ts';

// A bodyless POST arrives as null.
const AuctionBody = z.preprocess((v) => v ?? {}, z.object({ durationBlocks: z.number().int().min(10).max(7_200).optional() }));

const DRY_RUN_TTL_MS = 30_000;
const DRY_RUN_MAX = 200;
const dryRuns = new Map<string, { at: number; run: ReturnType<typeof dryRun> }>();

/** A dry run is many mirror, RPC and price reads: share one per case for 30 s, concurrent callers included. */
function cachedDryRun(caseId: string) {
  const now = Date.now();
  const hit = dryRuns.get(caseId);
  if (hit && now - hit.at < DRY_RUN_TTL_MS) return hit.run;
  for (const [id, e] of dryRuns) if (now - e.at >= DRY_RUN_TTL_MS) dryRuns.delete(id);
  if (dryRuns.size >= DRY_RUN_MAX) dryRuns.delete(dryRuns.keys().next().value!);
  const entry = { at: now, run: dryRun(caseId) };
  // Do not cache failures.
  entry.run.catch(() => dryRuns.get(caseId) === entry && dryRuns.delete(caseId));
  dryRuns.set(caseId, entry);
  return entry.run;
}

export const HISTORY_MAX = 500;
const HISTORY_TTL_MS = 15_000;

type SnapRow = { block: bigint; priceMicroUsdc: string; raisedMicroUsdc: string; createdAt: Date };

/** Newest-first rows to an ascending chart series. Snapshots are stored in micro-USD via the pinned currency's decimals. */
export const historyView = (newestFirst: SnapRow[]) =>
  [...newestFirst].reverse().map((r) => ({
    block: r.block.toString(),
    priceUsdcPerShare: fmtUsdc(BigInt(r.priceMicroUsdc)),
    raisedUsdc: fmtUsdc(BigInt(r.raisedMicroUsdc)),
    at: r.createdAt.toISOString()
  }));

// The auctioneer snapshots once a minute; pollers share one bounded read per auction.
const auctionHistory = keyedCache(
  async (auction: string) =>
    historyView(
      await prisma.ccaSnapshot.findMany({
        where: { auction },
        orderBy: { block: 'desc' },
        take: HISTORY_MAX,
        select: { block: true, priceMicroUsdc: true, raisedMicroUsdc: true, createdAt: true }
      })
    ),
  { max: 200, ttlMs: HISTORY_TTL_MS }
);

// chapter-core owns GET /cases and GET /cases/:id; settlement only adds sub-resources.
export const settlementRoutes: FastifyPluginAsync = async (base) => {
  const app = base.withTypeProvider<ZodTypeProvider>();

  app.post('/cases/:id/close', { preHandler: adminAuth, schema: { params: CaseIdParams } }, async (req, reply) => {
    const r = await closeCase(req.params.id, req.log, { manual: true });
    req.log.info({ caseId: req.params.id, result: r.status }, 'settlement close requested');
    if (r.status === 'NOT_ELIGIBLE') return fail(reply, 409, 'NOT_ELIGIBLE', r.reason);
    if (r.status === 'BUSY') return fail(reply, 409, 'BUSY', 'Case is being processed; retry shortly');
    if (r.status === 'FAILED') {
      req.log.warn({ caseId: req.params.id, outerId: r.outerId, err: r.error }, 'settlement close failed');
      return fail(reply, 502, 'CLOSE_FAILED', 'Close batch did not succeed', { outerId: r.outerId, status: publicCode(r.error) });
    }
    if (r.status === 'CLOSED') {
      return ok(reply, { status: r.status, batchTxId: toMirrorTxId(r.outerId), inners: r.inners.map((i) => ({ txId: toMirrorTxId(i.txId), status: i.status })) });
    }
    return ok(reply, r, r.status === 'PENDING' ? 202 : 200);
  });

  // Sepolia deploy + create is several 12 s blocks: lock the case now, finish in the background.
  app.post('/cases/:id/auction', { preHandler: adminAuth, schema: { params: CaseIdParams, body: AuctionBody } }, async (req, reply) => {
    const moved = await openAuction(req.params.id, req.body.durationBlocks);
    if (!moved) return fail(reply, 409, 'BUSY', 'Auction already being created');
    const id = req.params.id;
    runCreate(id, req.log).catch((e: unknown) => req.log.error({ caseId: id, err: errMsg(e) }, 'settlement auction create failed'));
    req.log.info({ caseId: id, durationBlocks: req.body.durationBlocks }, 'settlement auction requested');
    return ok(reply, { caseId: id, phase: 'CREATING', durationBlocks: req.body.durationBlocks }, 202);
  });

  app.get('/cases/:id/auction', { schema: { params: CaseIdParams } }, async (req, reply) => {
    const k = await prisma.case.findUnique({ where: { id: req.params.id }, select: { status: true, chapter: true, auction: true, successorEvm: true } });
    if (!k) return fail(reply, 404, 'NOT_FOUND', 'Case not found');
    const s = parseAuction(k.auction);
    if (!s) return fail(reply, 404, 'NO_AUCTION', 'Case has no auction');
    const [snap, history] = s.auction
      ? await Promise.all([prisma.ccaSnapshot.findFirst({ where: { auction: s.auction }, orderBy: { block: 'desc' } }), auctionHistory(s.auction)])
      : [null, []];
    const settle = s.settle;
    // Pinned currency; null on a Hedera row until create resolves decimals, so prices stay null rather than guessed.
    const cur = resolvedCurrency(s);
    const usdPerShare = (q96: string | undefined) => (q96 && cur ? fmtUsdc(q96ToUsdMicro(BigInt(q96), cur, 'ceil')) : null);
    return ok(reply, {
      caseId: req.params.id,
      status: k.status,
      phase: s.phase,
      chainId: profileFor(s.chain).chainId,
      currency: cur
        ? { address: cur.address, symbol: cur.symbol, decimals: cur.decimals, kind: cur.kind }
        : s.currency
          ? { address: s.currency.address, symbol: null, decimals: null, kind: s.currency.kind }
          : null,
      currencyLabel: (cur ?? s.currency)?.kind === 'TEST' ? testCurrencyLabel(cur?.symbol ?? 'token') : null,
      shares: s.shares ?? null,
      auction: s.auction ?? null,
      startBlock: s.startBlock ?? null,
      endBlock: s.endBlock ?? null,
      // Field names kept for clients (e2e stages sizes bids from this); values are USD per share in any currency.
      floorUsdcPerShare: usdPerShare(s.floorQ96),
      bids: Number(s.bids),
      latest: snap && {
        block: snap.block.toString(),
        priceUsdcPerShare: fmtUsdc(BigInt(snap.priceMicroUsdc)),
        raisedUsdc: fmtUsdc(BigInt(snap.raisedMicroUsdc)),
        clearingPriceQ96: snap.clearingPriceQ96,
        at: snap.createdAt.toISOString()
      },
      history,
      result:
        s.phase === 'SETTLED'
          ? {
              graduated: s.graduated ?? true,
              winner: s.winner ?? null,
              noWinnerReason: s.noWinnerReason ?? null,
              successorEvm: k.successorEvm,
              proceedsUsdc: fmtUsdc(BigInt(s.proceedsMicro ?? '0')),
              finalPriceUsdcPerShare: usdPerShare(settle?.finalPriceQ96),
              sweepCurrencyTx: settle?.sweepCurrencyTx ?? null,
              sweepTokensTx: settle?.sweepTokensTx ?? null
            }
          : s.phase === 'SETTLING' && settle?.bidCount
            ? { settling: { bidsProcessed: Number(settle.cursor ?? 0), bids: Number(settle.bidCount) } }
            : null,
      txs: { deployShares: s.create.sharesTx ?? null, create: s.create.createTx ?? null, fund: s.create.fundTx ?? null, arm: s.create.armTx ?? null, lastCheckpoint: s.lastCheckpointTx ?? null }
    });
  });

  app.get('/cases/:id/waterfall', { config: { rateLimit: { max: 20, timeWindow: '1 minute' } }, schema: { params: CaseIdParams } }, async (req, reply) => {
    const k = await prisma.case.findUnique({ where: { id: req.params.id }, select: { status: true, closeResult: true } });
    if (!k) return fail(reply, 404, 'NOT_FOUND', 'Case not found');
    // After close, report what was paid instead of re-valuing an empty estate.
    const cs = parseClose(k.closeResult);
    if (k.status === 'CLOSED' && cs) {
      return ok(reply, { caseId: req.params.id, status: k.status, executed: true, batchTxId: cs.outerId ? toMirrorTxId(cs.outerId) : null, waterfallHash: cs.waterfallHash, waterfall: cs.waterfall, lines: cs.lines, inners: cs.inners });
    }
    const r = await cachedDryRun(req.params.id);
    if (!r) return fail(reply, 404, 'NOT_FOUND', 'Case not found');
    return ok(reply, { ...r, executed: false });
  });
};
