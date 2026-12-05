import closeWithGrace from 'close-with-grace';
import { LISTEN_PORT, env } from './src/config/main-config.ts';
import { buildApp } from './src/app.ts';
import { prisma } from './src/lib/prisma.ts';
import { closeOperators } from './src/lib/hedera/operators.ts';
import { startWorkers } from './src/workers/index.ts';

const app = await buildApp();
const stopWorkers = env.WORKERS_ENABLED ? startWorkers(app.log) : async () => {};

app.addHook('onClose', async () => {
  await stopWorkers();
  closeOperators();
  await prisma.$disconnect();
});

// Keep below RAILWAY_DEPLOYMENT_DRAINING_SECONDS (30).
closeWithGrace({ delay: 25_000 }, async ({ signal, err }) => {
  if (err) app.log.error({ err }, 'fatal');
  app.log.info({ signal }, 'shutting down');
  await app.close();
});

await app.listen({ host: '::', port: LISTEN_PORT });
