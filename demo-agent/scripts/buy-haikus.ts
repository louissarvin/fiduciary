/**
 * Pay-per-call demand: <ROLE> buys <count> haikus over real x402 (HBAR, payee locked to this desk).
 * Usage: [DESK_HOME=<dir>] bun --env-file=<desk .env> scripts/buy-haikus.ts <ROLE> <count> [everySec]
 * With everySec, waits everySec plus or minus 50% between purchases, like a person coming back, not a loop.
 */
import { PRICE_CENTS, env } from '../src/config.ts';
import { tinybarForCents } from '../src/books.ts';
import { hbarBuyer } from '../src/buyer.ts';
import { exchangeRate } from '../src/hedera.ts';
import { DESK_URL, ensureKey, say } from './lib.ts';

const TOPICS = ['morning invoices', 'a quiet ledger', 'rain on the server room', 'first light on the books', 'a paid debt', 'autumn receipts'];
const [role, countArg, everyArg] = process.argv.slice(2);
const count = Number(countArg);
const every = everyArg === undefined ? 0 : Number(everyArg);
if (!role || !Number.isInteger(count) || count < 1 || count > 100 || !(every >= 0 && every <= 3600)) throw new Error('usage: buy-haikus.ts <ROLE> <count 1..100> [everySec 0..3600]');
const id = process.env[`${role}_ACCOUNT_ID`];
if (!id) throw new Error(`${role}_ACCOUNT_ID must be set`);

// Cap computed here, not taken from the seller: twice the list price.
const post = hbarBuyer(id, ensureKey(role), { payTo: env.HAIKU_DESK_ACCOUNT_ID, maxTinybar: tinybarForCents(PRICE_CENTS.haiku * 2n, await exchangeRate()) });
let bought = 0;
for (let i = 0; i < count; i++) {
  if (i > 0 && every > 0) await Bun.sleep(Math.round(every * (0.5 + Math.random()) * 1000));
  const r = await post(`${DESK_URL}/haiku`, { topic: TOPICS[i % TOPICS.length] });
  if (r.status !== 200 || !r.settlement?.success) {
    say(`${role} purchase ${i + 1} failed, stopping`, { status: r.status, body: r.body });
    break;
  }
  bought++;
}
say(`${role} bought ${bought}/${count} haikus`, { desk: env.HAIKU_DESK_ACCOUNT_ID });
