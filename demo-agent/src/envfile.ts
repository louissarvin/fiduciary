import { chmodSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

// DESK_HOME lets a second desk instance keep its own .env and out/ next to the first.
export const DESK_HOME = process.env.DESK_HOME ?? join(import.meta.dir, '..');
export const ENV_PATH = join(DESK_HOME, '.env');

/** Upserts `KEY=value` in demo-agent/.env (mode 600) and process.env. Never logs the value. */
export function setEnvVar(key: string, value: string, path = ENV_PATH) {
  if (!/^[A-Z][A-Z0-9_]*$/.test(key) || /[\r\n]/.test(value)) throw new Error(`bad env entry ${key}`);
  const lines = existsSync(path) ? readFileSync(path, 'utf8').split('\n').filter((l, i, a) => l !== '' || i < a.length - 1) : [];
  const i = lines.findIndex((l) => l.startsWith(`${key}=`));
  if (i >= 0) lines[i] = `${key}=${value}`;
  else lines.push(`${key}=${value}`);
  writeFileSync(path, `${lines.join('\n')}\n`, { mode: 0o600 });
  chmodSync(path, 0o600);
  process.env[key] = value;
}
