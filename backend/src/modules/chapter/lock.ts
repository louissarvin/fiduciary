import { createHash } from 'node:crypto';
import pg from 'pg';
import type { FastifyBaseLogger } from 'fastify';
import { env } from '../../config/main-config.ts';

export type Log = Pick<FastifyBaseLogger, 'info' | 'warn' | 'error'>;

export type LockBackend = { tryAcquire(key: bigint): Promise<boolean>; release(key: bigint): Promise<void> };

/** Signed 64-bit advisory lock id for a lock name. */
export const lockKey = (name: string) => createHash('sha256').update(`fiduciary:${name}`).digest().readBigInt64BE(0);

/**
 * In-process guard first (session advisory locks stack within one session, so they cannot stop
 * this process re-entering), then a cross-replica lock from `backend`.
 */
export function createLocker(backend: LockBackend) {
  const busy = new Set<string>();
  return async function withLock<T>(name: string, fn: () => Promise<T>): Promise<T | null> {
    if (busy.has(name)) return null;
    busy.add(name);
    try {
      const key = lockKey(name);
      if (!(await backend.tryAcquire(key))) return null;
      try {
        return await fn();
      } finally {
        await backend.release(key);
      }
    } finally {
      busy.delete(name);
    }
  };
}

// One dedicated session: session-level advisory locks must be unlocked on the connection that took them,
// which a pooled Prisma query cannot guarantee.
let session: Promise<pg.Client> | null = null;

const connect = () =>
  (session ??= (async () => {
    const c = new pg.Client({ connectionString: env.DATABASE_URL, connectionTimeoutMillis: 5_000 });
    // Postgres drops every advisory lock of a lost session, so a broken connection is simply replaced.
    c.on('error', () => void (session = null));
    c.on('end', () => void (session = null));
    try {
      await c.connect();
      return c;
    } catch (e) {
      session = null;
      throw e;
    }
  })());

export const pgAdvisoryLocks: LockBackend = {
  async tryAcquire(key) {
    const c = await connect();
    const r = await c.query<{ ok: boolean }>('SELECT pg_try_advisory_lock($1::bigint) AS ok', [key.toString()]);
    return r.rows[0]?.ok === true;
  },
  async release(key) {
    const c = await session?.catch(() => null);
    if (!c) return; // session gone: the server already released its locks
    try {
      await c.query('SELECT pg_advisory_unlock($1::bigint)', [key.toString()]);
    } catch {
      // Ending the session is the only other way to free the lock.
      session = null;
      await c.end().catch(() => {});
    }
  },
};

/** Runs fn unless another holder, in this process or another replica, has the name; null when skipped. */
export const withLock = createLocker(pgAdvisoryLocks);

/** Closes the lock session so scripts can exit. */
export async function closeLocks() {
  const c = await session?.catch(() => null);
  session = null;
  await c?.end().catch(() => {});
}

export { errMsg } from '../../utils/errMsg.ts';
