import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { PrivateKey } from '@hiero-ledger/sdk';
import { env } from '../src/config.ts';
import { DESK_HOME, setEnvVar } from '../src/envfile.ts';

export const OUT = join(DESK_HOME, 'out');
const STATE = join(OUT, 'demo-state.json');
export const DESK_URL = `http://127.0.0.1:${env.PORT}`;

/** Public ids and tx ids only; keys live in .env. */
export type DemoState = Record<string, unknown> & {
  accounts?: Record<string, { accountId: string; evm: string; fundedBy: string; fundTx?: string }>;
};
export function loadState(): DemoState {
  return existsSync(STATE) ? (JSON.parse(readFileSync(STATE, 'utf8')) as DemoState) : {};
}
export function saveState(s: DemoState) {
  mkdirSync(OUT, { recursive: true });
  writeFileSync(STATE, `${JSON.stringify(s, null, 2)}\n`);
}

/** Loads `${name}_PRIVATE_KEY` or generates and persists a new ECDSA key before any account exists for it. */
export function ensureKey(name: string) {
  const k = `${name}_PRIVATE_KEY`;
  const existing = process.env[k];
  if (existing) return PrivateKey.fromStringECDSA(existing);
  const key = PrivateKey.generateECDSA();
  setEnvVar(k, key.toStringRaw());
  return key;
}

export async function admin<T = Record<string, unknown>>(path: string, body: unknown = {}): Promise<T> {
  const res = await fetch(DESK_URL + path, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${env.ADMIN_TOKEN}` },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(120_000),
  });
  const json = (await res.json().catch(() => ({}))) as T;
  if (!res.ok) throw new Error(`${path} ${res.status} ${JSON.stringify(json)}`);
  return json;
}

export async function deskUp() {
  try {
    return (await fetch(`${DESK_URL}/health`, { signal: AbortSignal.timeout(3_000) })).ok;
  } catch {
    return false;
  }
}

export const say = (msg: string, data?: unknown) => console.log(data === undefined ? msg : `${msg} ${JSON.stringify(data)}`);
