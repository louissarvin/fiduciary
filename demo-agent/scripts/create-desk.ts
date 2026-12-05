/**
 * Creates a second desk instance in its own DESK_HOME: a fresh desk account funded by HAIKU_OWNER, its own .env
 * (mode 600, keys never printed) and a demo-state.json that reuses the faucet-funded customers, Quill and FAKE_CLAIMANT.
 * Usage (from demo-agent/, with the base .env loaded): bun scripts/create-desk.ts <DESK_HOME> <port> [initialHbar]
 * Then: DESK_HOME=<dir> bun --env-file=<dir>/.env src/index.ts, and the setup steps with the same prefix.
 */
import { randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { AccountCreateTransaction, Hbar, PrivateKey } from '@hiero-ledger/sdk';
import { env } from '../src/config.ts';
import { ENV_PATH, setEnvVar } from '../src/envfile.ts';
import { makeOperator } from '../src/hedera.ts';
import { loadState } from './lib.ts';

const [homeArg, portArg, hbarArg] = process.argv.slice(2);
if (!homeArg || !portArg) throw new Error('usage: create-desk.ts <DESK_HOME> <port> [initialHbar]');
const home = resolve(homeArg);
const port = Number(portArg);
if (!Number.isInteger(port) || port <= 0 || port === env.PORT) throw new Error('port must be a free integer different from the base desk');
const envPath = join(home, '.env');
if (existsSync(envPath)) throw new Error(`${envPath} exists; refusing to overwrite a desk`);

// Shared counterparties: same keys, so the second desk's customers stay at arm's length (faucet-funded).
const SHARED = ['GROQ_API_KEY', 'GROQ_MODEL', 'HAIKU_OWNER_ACCOUNT_ID', 'HAIKU_OWNER_PRIVATE_KEY', 'FIDUCIARY_URL', 'HEARTBEAT_EVERY_SEC'];
for (const n of ['CUSTOMER_1', 'CUSTOMER_2', 'QUILL', 'FAKE_CLAIMANT']) SHARED.push(`${n}_ACCOUNT_ID`, `${n}_PRIVATE_KEY`);

mkdirSync(join(home, 'out'), { recursive: true });
for (const k of SHARED) {
  const v = process.env[k];
  if (v) setEnvVar(k, v, envPath);
}
setEnvVar('ADMIN_TOKEN', randomBytes(32).toString('hex'), envPath);
setEnvVar('PORT', String(port), envPath);
setEnvVar('DB_PATH', join(home, 'out', 'haiku-desk.sqlite'), envPath);

const owner = makeOperator(env.HAIKU_OWNER_ACCOUNT_ID, env.HAIKU_OWNER_PRIVATE_KEY);
try {
  const key = PrivateKey.generateECDSA();
  setEnvVar('HAIKU_DESK_PRIVATE_KEY', key.toStringRaw(), envPath);
  const tx = new AccountCreateTransaction()
    .setECDSAKeyWithAlias(key.publicKey)
    .setInitialBalance(Hbar.fromTinybars((BigInt(Math.round(Number(hbarArg ?? 5) * 1e8))).toString()))
    .setMaxAutomaticTokenAssociations(-1)
    .setAccountMemo('fiduciary demo desk')
    .freezeWith(owner.client);
  await tx.sign(key);
  const resp = await tx.execute(owner.client);
  const id = (await resp.getReceipt(owner.client)).accountId!.toString();
  setEnvVar('HAIKU_DESK_ACCOUNT_ID', id, envPath);

  const base = loadState();
  const accounts = Object.fromEntries(Object.entries(base.accounts ?? {}).filter(([n]) => ['CUSTOMER_1', 'CUSTOMER_2', 'QUILL', 'FAKE_CLAIMANT'].includes(n)));
  writeFileSync(join(home, 'out', 'demo-state.json'), `${JSON.stringify({ accounts }, null, 2)}\n`);
  console.log(JSON.stringify({ deskHome: home, desk: id, evm: `0x${key.publicKey.toEvmAddress()}`, createTx: resp.transactionId.toString(), port, baseEnv: ENV_PATH, sharedAccounts: Object.keys(accounts) }, null, 1));
} finally {
  owner.client.close();
}
