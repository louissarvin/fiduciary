import { describe, expect, it } from 'bun:test';
import { keyedCache } from './keyedCache.ts';

const counting = <V>(value: (k: string) => V) => {
  const calls: string[] = [];
  return { calls, load: async (k: string) => (calls.push(k), value(k)) };
};

describe('keyedCache', () => {
  it('concurrent callers for one key share a single load', async () => {
    const { calls, load } = counting((k) => k.toUpperCase());
    const get = keyedCache(load, { max: 10 });
    expect(await Promise.all([get('a'), get('a'), get('a')])).toEqual(['A', 'A', 'A']);
    expect(calls).toEqual(['a']);
  });

  it('stores only values passing keep', async () => {
    const { calls, load } = counting((k) => (k === 'final' ? { status: 'done' } : { status: 'running' }));
    const get = keyedCache(load, { max: 10, keep: (v) => v.status === 'done' });
    await get('final');
    await get('final');
    await get('live');
    await get('live');
    expect(calls).toEqual(['final', 'live', 'live']);
    expect(get.size()).toBe(1);
  });

  it('expires entries after ttlMs', async () => {
    let t = 0;
    const { calls, load } = counting((k) => k);
    const get = keyedCache(load, { max: 10, ttlMs: 3_000, now: () => t });
    await get('a');
    t = 2_999;
    await get('a');
    t = 3_000;
    await get('a');
    expect(calls).toEqual(['a', 'a']);
  });

  it('evicts the least recently used key past max', async () => {
    const { calls, load } = counting((k) => k);
    const get = keyedCache(load, { max: 2 });
    await get('a');
    await get('b');
    await get('a'); // a is now most recent
    await get('c'); // evicts b
    expect(get.size()).toBe(2);
    await get('a');
    await get('b');
    expect(calls).toEqual(['a', 'b', 'c', 'b']);
  });

  it('a failed load is not cached and the next call retries', async () => {
    let fail = true;
    const get = keyedCache(async (k: string) => {
      if (fail) throw new Error('down');
      return k;
    }, { max: 10 });
    await expect(get('a')).rejects.toThrow('down');
    fail = false;
    expect(await get('a')).toBe('a');
  });
});
