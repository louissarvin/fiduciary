import { describe, expect, test } from 'bun:test';
import { createLocker, lockKey, type LockBackend } from './lock.ts';

/** Stand-in for Postgres: one lock table shared by every replica. */
const sharedDb = () => {
  const held = new Set<bigint>();
  const backend: LockBackend = {
    tryAcquire: async (k) => (held.has(k) ? false : (held.add(k), true)),
    release: async (k) => void held.delete(k),
  };
  return { held, backend };
};

describe('withLock across replicas', () => {
  test('a second replica is skipped while the first holds the name', async () => {
    const db = sharedDb();
    const a = createLocker(db.backend);
    const b = createLocker(db.backend);
    let release!: () => void;
    const first = a('case:1', () => new Promise<string>((r) => (release = () => r('a'))));
    await Bun.sleep(0);
    expect(await b('case:1', async () => 'b')).toBeNull();
    expect(await b('case:2', async () => 'b')).toBe('b');
    release();
    expect(await first).toBe('a');
    expect(await b('case:1', async () => 'b')).toBe('b');
    expect(db.held.size).toBe(0);
  });

  test('the same replica cannot re-enter a held name', async () => {
    const db = sharedDb();
    const a = createLocker(db.backend);
    const inner = await a('k', () => a('k', async () => 'inner'));
    expect(inner).toBeNull();
  });

  test('the lock is released when fn throws', async () => {
    const db = sharedDb();
    const a = createLocker(db.backend);
    await expect(a('k', async () => { throw new Error('boom'); })).rejects.toThrow('boom');
    expect(db.held.size).toBe(0);
    expect(await a('k', async () => 1)).toBe(1);
  });

  test('a backend that cannot lock skips the work', async () => {
    const a = createLocker({ tryAcquire: async () => false, release: async () => {} });
    let ran = false;
    expect(await a('k', async () => (ran = true))).toBeNull();
    expect(ran).toBe(false);
  });
});

describe('lockKey', () => {
  test('stable, distinct, signed 64-bit', () => {
    expect(lockKey('case:abc')).toBe(lockKey('case:abc'));
    expect(lockKey('case:abc')).not.toBe(lockKey('case:abd'));
    for (const n of ['a', 'scan:0.0.1', 'settle:x']) {
      const k = lockKey(n);
      expect(k >= -(2n ** 63n) && k < 2n ** 63n).toBe(true);
    }
  });
});
