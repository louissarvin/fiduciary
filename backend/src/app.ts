import Fastify from 'fastify';
import cors from '@fastify/cors';
import helmet from '@fastify/helmet';
import rateLimit from '@fastify/rate-limit';
import { serializerCompiler, validatorCompiler, type ZodTypeProvider } from 'fastify-type-provider-zod';
import { env, IS_DEV } from './config/main-config.ts';
import { errorHandler, fail, ok } from './utils/errorHandler.ts';
import { registerPaidRoutes } from './lib/x402/server.ts';
import { auditRoutes } from './modules/audit/routes.ts';
import { chapterRoutes, claimWindowGate } from './modules/chapter/routes.ts';
import { booksRoutes } from './modules/books/routes.ts';
import { premortemRoutes } from './modules/chapter/premortem.ts';
import { settlementRoutes } from './modules/settlement/routes.ts';
import { discoveryRoutes } from './modules/discovery/routes.ts';
import { reputationRoutes } from './modules/reputation/routes.ts';
import { opsRoutes } from './modules/ops/routes.ts';
import { webRoutes } from './modules/web/routes.ts';
import { auditTrail } from './lib/hedera/auditTrail.ts';

const REDACT = ['authorization', 'cookie', '"payment-signature"', '"x-payment"', '"payment-response"'];

// req.ip honours X-Forwarded-For only from TRUST_PROXY peers; raw client headers are never keys.
export const trustProxySetting = (raw: string | undefined) => {
  const list = (raw ?? '').split(',').map((s) => s.trim()).filter(Boolean);
  return list.length ? list : false;
};

/** WEB_URL's origin plus WEB_ORIGINS as exact origins; a WEB_ORIGINS entry with a path or wildcard fails startup. */
export function webOrigins(webUrl: string, extra: string | undefined) {
  const out = new Set([new URL(webUrl).origin]);
  for (const raw of (extra ?? '').split(',').map((s) => s.trim()).filter(Boolean)) {
    const u = URL.parse(raw);
    if (!u || !/^https?:$/.test(u.protocol) || u.origin !== raw.replace(/\/$/, '')) throw new Error(`invalid WEB_ORIGINS entry: ${raw.slice(0, 100)}`);
    out.add(u.origin);
  }
  return [...out];
}

// x402 v2 sends PAYMENT-SIGNATURE, v1 X-PAYMENT; @x402/fetch also sets Access-Control-Expose-Headers on the paid retry.
// ngrok-skip-browser-warning lets browser fetches bypass the ngrok free-plan interstitial.
export const corsOptions = (origin: string[] | true) => ({
  origin,
  methods: ['GET', 'HEAD', 'POST'],
  allowedHeaders: ['Content-Type', 'Authorization', 'PAYMENT-SIGNATURE', 'X-PAYMENT', 'Access-Control-Expose-Headers', 'ngrok-skip-browser-warning'],
  exposedHeaders: ['PAYMENT-REQUIRED', 'PAYMENT-RESPONSE', 'X-PAYMENT-RESPONSE', 'Retry-After'],
  maxAge: 600,
});

export async function buildApp() {
  const app = Fastify({
    trustProxy: trustProxySetting(env.TRUST_PROXY),
    bodyLimit: 64 * 1024,
    requestTimeout: 120_000,
    logger: {
      level: env.LOG_LEVEL,
      redact: { paths: REDACT.flatMap((h) => [`req.headers.${h}`, `headers.${h}`]), censor: '[redacted]' },
      ...(IS_DEV && { transport: { target: 'pino-pretty' } }),
    },
  }).withTypeProvider<ZodTypeProvider>();

  app.setValidatorCompiler(validatorCompiler);
  app.setSerializerCompiler(serializerCompiler);
  app.setErrorHandler(errorHandler);

  await app.register(helmet, { global: true });
  // Registered before x402 so 402 responses carry the expose headers.
  await app.register(cors, corsOptions(env.NODE_ENV === 'production' ? webOrigins(env.WEB_URL, env.WEB_ORIGINS) : true));
  await app.register(rateLimit, { global: true, max: 120, timeWindow: '1 minute' });

  // x402 verifies in an instance onRequest hook, ahead of route-level limiters: throttle paid POSTs first.
  const paidLimit = app.createRateLimit({ max: 30, timeWindow: '1 minute' });
  app.addHook('onRequest', async (req, reply) => {
    if (req.method !== 'POST') return;
    const l = await paidLimit(req);
    if (!l.isAllowed && l.isExceeded) return fail(reply, 429, 'RATE_LIMITED', 'Too many requests');
  });
  app.addHook('onRequest', claimWindowGate());
  registerPaidRoutes(app);

  app.setNotFoundHandler({ preHandler: app.rateLimit() }, (_req, reply) => fail(reply, 404, 'NOT_FOUND', 'Route not found'));

  // Liveness only: unlimited, so a DB round trip here let one client load the shared pool. /health/ready checks the DB.
  app.get('/health', { config: { rateLimit: false } }, async (_req, reply) => ok(reply, { status: 'ok', network: env.HEDERA_NETWORK }));

  await app.register(auditRoutes);
  await app.register(premortemRoutes);
  await app.register(chapterRoutes, { prefix: '/chapter' });
  await app.register(settlementRoutes, { prefix: '/chapter' });
  await app.register(booksRoutes);
  await app.register(discoveryRoutes);
  await app.register(reputationRoutes);
  await app.register(opsRoutes);
  await app.register(webRoutes);

  auditTrail.log = app.log;
  app.addHook('onClose', () => auditTrail.flush(5_000));

  return app;
}
