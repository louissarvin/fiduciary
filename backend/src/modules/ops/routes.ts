import type { FastifyInstance } from 'fastify';
import { fail, ok } from '../../utils/errorHandler.ts';
import { cachedReadiness, defaultProbes, type Probe } from './readiness.ts';
import { ccaConfig, SEPOLIA_USDC } from '../settlement/cca-chain.ts';

/** Which chain and currency new Chapter 11 auctions would use, so operators and the e2e runner can check before one exists. */
export function auctionConfigView(cfg = ccaConfig()) {
  if (!cfg.ok) return { ok: false as const, reason: cfg.reason.slice(0, 200) };
  const currency = cfg.currency ?? { address: SEPOLIA_USDC.address, kind: SEPOLIA_USDC.kind };
  return { ok: true as const, chain: cfg.profile.chain, chainId: cfg.profile.chainId, currency, validationHook: cfg.validationHook, minBidMicro: cfg.minBidMicro.toString(), durationMinutes: cfg.durationMinutes };
}

export type OpsOptions = { probes?: Probe[]; ttlMs?: number; timeoutMs?: number };

/** GET /health/ready: 200 while DB and mirror are up (others listed as degraded), 503 otherwise. */
export async function opsRoutes(app: FastifyInstance, opts: OpsOptions) {
  const readiness = cachedReadiness(opts.probes ?? defaultProbes, opts.ttlMs, opts.timeoutMs);

  app.get('/health/ready', { config: { rateLimit: { max: 30, timeWindow: '1 minute' } } }, async (req, reply) => {
    const r = await readiness();
    reply.header('cache-control', 'no-store');
    const body = { status: r.ready ? (r.degraded.length ? 'degraded' : 'ready') : 'not_ready', degraded: r.degraded, checks: r.checks, checkedAt: r.checkedAt, auction: auctionConfigView() };
    if (r.ready) return ok(reply, body);
    req.log.warn({ degraded: r.degraded }, 'readiness failed');
    return fail(reply, 503, 'NOT_READY', 'A critical dependency is down', body);
  });
}
