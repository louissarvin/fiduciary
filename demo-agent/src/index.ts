import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { env, HBAR, PACK_CREDITS, PRICE_CENTS } from './config.ts';
import { tinybarForCents } from './books.ts';
import { setEnvVar } from './envfile.ts';
import { createTopic, exchangeRate, makeOperator } from './hedera.ts';
import { tick } from './heartbeat.ts';
import { LEDGER_MEMO } from './ledger-schema.ts';
import { buildServer, type Prices } from './server.ts';
import { Store } from './store.ts';

mkdirSync(dirname(env.DB_PATH), { recursive: true });
const store = new Store(env.DB_PATH);
const op = makeOperator(env.HAIKU_DESK_ACCOUNT_ID, env.HAIKU_DESK_PRIVATE_KEY);

let ledgerTopicId = env.HAIKU_LEDGER_TOPIC_ID;
if (!ledgerTopicId) {
  ledgerTopicId = await createTopic(op, LEDGER_MEMO);
  setEnvVar('HAIKU_LEDGER_TOPIC_ID', ledgerTopicId);
}

// HBAR prices are fixed once at OPEN so the folded credit unit never drifts with the exchange rate.
if (!store.get('unit_tinybar')) {
  const rate = await exchangeRate();
  store.set('unit_tinybar', tinybarForCents(PRICE_CENTS.credit, rate).toString());
  store.set('haiku_tinybar', tinybarForCents(PRICE_CENTS.haiku, rate).toString());
}
const unit = BigInt(store.get('unit_tinybar')!);
const prices: Prices = { unitAtomic: unit, packTinybar: unit * BigInt(PACK_CREDITS), haikuTinybar: BigInt(store.get('haiku_tinybar')!) };

const { app, desk } = buildServer({ store, op, ownerId: env.HAIKU_OWNER_ACCOUNT_ID, ledgerTopicId, prices });
app.log.info({ agent: op.id, ledgerTopicId, prices: { unit: unit.toString(), haiku: prices.haikuTinybar.toString() } }, 'haiku desk booting');

if (!store.hasEntry('OPEN')) store.enqueue({ type: 'OPEN', agent: op.id, owner: env.HAIKU_OWNER_ACCOUNT_ID, asset: HBAR, creditUnitAtomic: unit.toString() });
await desk.ledger.flush();

const beat = () => tick(desk).catch((e) => app.log.error({ err: (e as Error).message }, 'heartbeat failed'));
const timers = [setInterval(beat, env.HEARTBEAT_EVERY_SEC * 1000), setInterval(() => void desk.ledger.flush(), 30_000)];

let closing = false;
const shutdown = async (signal: string) => {
  if (closing) return;
  closing = true;
  app.log.info({ signal }, 'shutting down');
  timers.forEach(clearInterval);
  await app.close();
  await desk.ledger.flush().catch(() => undefined);
  op.client.close();
  store.db.close();
  process.exit(0);
};
process.on('SIGINT', () => void shutdown('SIGINT'));
process.on('SIGTERM', () => void shutdown('SIGTERM'));

await app.listen({ host: env.HOST, port: env.PORT });
void beat();
