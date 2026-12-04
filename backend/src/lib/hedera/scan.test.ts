import { describe, expect, test } from 'bun:test';
import type { TopicMessage } from './mirror.ts';
import { maxTs, nextLinkFloor, scanTopic, tsNanos, type ScanPage, type ScanStore } from './scan.ts';

const msg = (seq: number, ts: string, payer = '0.0.666'): TopicMessage => ({ consensus_timestamp: ts, message: Buffer.from('junk').toString('base64'), payer_account_id: payer, sequence_number: seq, running_hash: '', chunk_info: null });

/** Fake mirror over a topic: 100 per page, `timestamp=gt:` next links like the real one. */
function fakeMirror(all: TopicMessage[], limit = 100) {
  const calls: string[] = [];
  const fetch = async (path: string): Promise<ScanPage> => {
    calls.push(path);
    const gt = tsNanos(nextLinkFloor(path)!);
    const page = all.filter((m) => tsNanos(m.consensus_timestamp) > gt).slice(0, limit);
    const last = page[page.length - 1];
    return { messages: page, next: page.length === limit ? `/api/v1/topics/0.0.1/messages?order=asc&limit=${limit}&timestamp=gt:${last!.consensus_timestamp}` : null };
  };
  return { fetch, calls };
}

const memStore = (start: string | null = null) => {
  const rows = new Map<string, { lastTs: string; caughtUp: boolean }>();
  if (start) rows.set('0.0.1', { lastTs: start, caughtUp: false });
  const store: ScanStore = { load: async (t) => rows.get(t)?.lastTs ?? null, save: async (t, lastTs, caughtUp) => void rows.set(t, { lastTs, caughtUp }) };
  return { rows, store };
};

const spam = (n: number, fromSec = 1_000) => Array.from({ length: n }, (_, i) => msg(i + 1, `${fromSec + i}.000000001`));

describe('scanTopic', () => {
  test('2,100 junk messages are worked through across ticks, never restarting', async () => {
    const all = [...spam(2_100), msg(2_101, '9999.000000000', '0.0.42')];
    const m = fakeMirror(all);
    const s = memStore();
    const seen: number[] = [];
    const tick = () => scanTopic('0.0.1', { maxPages: 10, initialTs: async () => '0.0', store: s.store, fetch: m.fetch, onPage: async (ms) => void seen.push(...ms.map((x) => x.sequence_number)) });
    const r1 = await tick();
    expect(r1).toMatchObject({ pages: 10, messages: 1_000, caughtUp: false });
    const r2 = await tick();
    expect(r2.caughtUp).toBe(false);
    const r3 = await tick();
    expect(r3.caughtUp).toBe(true);
    expect(seen).toEqual(all.map((x) => x.sequence_number));
    expect(s.rows.get('0.0.1')).toEqual({ lastTs: '9999.000000000', caughtUp: true });
    // Fourth tick starts after the head, it does not re-read anything.
    const r4 = await tick();
    expect(r4.messages).toBe(0);
    expect(m.calls[m.calls.length - 1]).toContain('timestamp=gt:9999.000000000');
  });

  test('resumes from the stored cursor, not from initialTs', async () => {
    const m = fakeMirror(spam(5));
    const s = memStore('1002.000000001');
    const seen: number[] = [];
    await scanTopic('0.0.1', { maxPages: 5, initialTs: async () => '0.0', store: s.store, fetch: m.fetch, onPage: async (ms) => void seen.push(...ms.map((x) => x.sequence_number)) });
    expect(seen).toEqual([4, 5]);
  });

  test('an empty time slice still advances to the next link floor', async () => {
    const s = memStore();
    let n = 0;
    const fetch = async (): Promise<ScanPage> => (n++ === 0 ? { messages: [], next: '/api/v1/topics/0.0.1/messages?limit=100&timestamp=gt:5000.000000000' } : { messages: [], next: null });
    const r = await scanTopic('0.0.1', { maxPages: 1, initialTs: async () => '100.0', store: s.store, fetch, onPage: async () => {} });
    expect(r).toMatchObject({ caughtUp: false, lastTs: '5000.000000000' });
  });

  test('a failing page handler leaves the cursor before that page', async () => {
    const m = fakeMirror(spam(250));
    const s = memStore();
    let pages = 0;
    const onPage = async () => {
      if (++pages === 2) throw new Error('db down');
    };
    await expect(scanTopic('0.0.1', { maxPages: 5, initialTs: async () => '0.0', store: s.store, fetch: m.fetch, onPage })).rejects.toThrow('db down');
    expect(s.rows.get('0.0.1')?.lastTs).toBe('1099.000000001');
  });

  test('an unknown topic is never reported current', async () => {
    const r = await scanTopic('0.0.1', { maxPages: 3, initialTs: async () => '1.0', store: memStore().store, fetch: async () => null, onPage: async () => {} });
    expect(r.caughtUp).toBe(false);
  });
});

describe('timestamps', () => {
  test('compare numerically, not by string width', () => {
    expect(maxTs('999.9', '1000.0')).toBe('1000.0');
    expect(tsNanos('1.5')).toBe(1_500_000_000n);
    expect(() => tsNanos('abc')).toThrow();
  });
  test('next link floor', () => {
    expect(nextLinkFloor('/api/v1/topics/0.0.1/messages?order=asc&timestamp=gt:12.000000003&timestamp=lte:99.0')).toBe('12.000000003');
    expect(nextLinkFloor(null)).toBeNull();
    expect(nextLinkFloor('/api/v1/topics/0.0.1/messages?order=asc')).toBeNull();
  });
});
