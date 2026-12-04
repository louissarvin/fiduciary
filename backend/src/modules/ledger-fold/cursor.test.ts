import { describe, expect, test } from 'bun:test';
import type { TopicMessage } from '../../lib/hedera/mirror.ts';
import { nextLinkFloor, tsNanos, type ScanPage } from '../../lib/hedera/scan.ts';
import { FOLD_VERSION, foldTopic, type FoldStore, type SavedFold } from './cursor.ts';
import { foldLedger } from './fold.ts';
import { AGENT, C1, QUILL, STRANGER, topicMsg } from './fixtures.ts';

const TOPIC = '0.0.8000';
const HEARTBEATS = 5_400; // 55 pages of 100: past the old 50-page cap

/** OPEN, a long run of heartbeats with foreign noise, chunked entries across page edges, then a late sale and PETITION. */
function longLedger(): TopicMessage[] {
  const msgs: TopicMessage[] = [];
  let seq = 0;
  let entry = 0;
  const put = (body: Record<string, unknown>, payer = AGENT) => msgs.push(topicMsg(++seq, payer, { v: 1, seq: ++entry, ...body }));
  const putChunked = (body: Record<string, unknown>) => {
    const full = JSON.stringify({ v: 1, seq: ++entry, ...body });
    const validStart = `${1796290000 + seq + 1}.000000009`;
    const cut = Math.floor(full.length / 2);
    msgs.push(topicMsg(++seq, AGENT, null, { number: 1, total: 2, part: full.slice(0, cut), validStart }));
    msgs.push(topicMsg(++seq, AGENT, null, { number: 2, total: 2, part: full.slice(cut), validStart }));
  };
  put({ type: 'OPEN', asset: '0.0.429274', creditUnitAtomic: '100000' });
  for (let i = 0; i < HEARTBEATS; i++) {
    // Chunk 1 lands as the last message of a page, chunk 2 opens the next one.
    if (seq % 100 === 99 && i % 7 === 0) putChunked({ type: 'PAYABLE', supplier: QUILL, invoiceId: `inv-${i}`, amountAtomic: '1000', memo: 'x'.repeat(120) });
    if (i % 500 === 0) msgs.push(topicMsg(++seq, STRANGER, { v: 1, type: 'CREDIT_SOLD', customer: STRANGER, credits: 1, paidAtomic: '1', txId: `${STRANGER}@${i}.1` }));
    put({ type: 'HEARTBEAT', runwayHours: 1000 + i });
  }
  put({ type: 'CREDIT_SOLD', customer: C1, credits: 3, paidAtomic: '300000', txId: `${C1}@1796299999.000000001`, customerCredits: 3 });
  put({ type: 'PETITION', chapter: '11', reason: 'late petition' });
  return msgs;
}

/** Mirror over one topic: 100 per page, `timestamp=gt:` next links, null next at the head. */
const fakeMirror =
  (all: TopicMessage[]) =>
  async (path: string): Promise<ScanPage> => {
    const gt = tsNanos(nextLinkFloor(path)!);
    const page = all.filter((m) => tsNanos(m.consensus_timestamp) > gt).slice(0, 100);
    const last = page[page.length - 1];
    return { messages: page, next: page.length === 100 ? `/api/v1/topics/${TOPIC}/messages?order=asc&limit=100&timestamp=gt:${last!.consensus_timestamp}` : null };
  };

/** In-memory FoldStore with the same compare-and-set rule as the DB one. */
function memStore(initial: SavedFold | null = null) {
  let row = initial && structuredClone(initial);
  const store: FoldStore = {
    load: async () => row && structuredClone(row),
    save: async (_t, _a, expected, next) => {
      if (expected ? row?.version !== expected.version || row.lastTs !== expected.lastTs : row) return false;
      row = structuredClone(next);
      return true;
    },
  };
  return { store, row: () => row };
}

describe('foldTopic', () => {
  const all = longLedger();
  const fetch = fakeMirror(all);
  const oneShot = foldLedger(all, AGENT);

  test('fixture is longer than the old cap and its tail matters', () => {
    expect(all.length).toBeGreaterThan(50 * 100);
    expect(oneShot.petition?.reason).toBe('late petition');
    expect(oneShot.lastHeartbeat?.runwayHours).toBe(1000 + HEARTBEATS - 1);
    expect(Object.keys(oneShot.suppliers[QUILL]!.invoices).length).toBeGreaterThan(3);
  });

  test('a ledger past 50 pages is not caught up after one call and matches the full fold after the next', async () => {
    const { store } = memStore();
    const first = await foldTopic(TOPIC, AGENT, { maxPages: 50, store, fetch });
    expect(first.caughtUp).toBe(false);
    expect(first.fold.petition).toBeNull();
    const second = await foldTopic(TOPIC, AGENT, { maxPages: 50, store, fetch });
    expect(second.caughtUp).toBe(true);
    expect(second.fold).toEqual(oneShot);
  });

  test('one page per call, chunks split across every call boundary, still equals the one-shot fold', async () => {
    const { store } = memStore();
    let r = await foldTopic(TOPIC, AGENT, { maxPages: 1, store, fetch });
    for (let i = 0; !r.caughtUp && i < 100; i++) r = await foldTopic(TOPIC, AGENT, { maxPages: 1, store, fetch });
    expect(r.caughtUp).toBe(true);
    expect(r.fold).toEqual(oneShot);
  });

  test('new messages after catching up are folded from the saved position', async () => {
    const { store } = memStore();
    const head = all.slice(0, 3_000);
    expect((await foldTopic(TOPIC, AGENT, { maxPages: 100, store, fetch: fakeMirror(head) })).caughtUp).toBe(true);
    const r = await foldTopic(TOPIC, AGENT, { maxPages: 100, store, fetch });
    expect(r.pages).toBeLessThan(40);
    expect(r.fold).toEqual(oneShot);
  });

  test('a reader that loses the compare-and-set keeps a correct result and does not overwrite the winner', async () => {
    const shared = memStore();
    const winner = await foldTopic(TOPIC, AGENT, { maxPages: 100, store: shared.store, fetch });
    const stale: FoldStore = { load: async () => null, save: shared.store.save };
    const loser = await foldTopic(TOPIC, AGENT, { maxPages: 100, store: stale, fetch });
    expect(loser.fold).toEqual(oneShot);
    expect(winner.fold).toEqual(oneShot);
    expect(shared.row()!.lastTs).toBe(all[all.length - 1]!.consensus_timestamp);
  });

  test('a state from another fold version is discarded and refolded from genesis', async () => {
    const { store, row } = memStore({ version: FOLD_VERSION - 1, lastTs: all[all.length - 1]!.consensus_timestamp, state: { junk: true } });
    const r = await foldTopic(TOPIC, AGENT, { maxPages: 100, store, fetch });
    expect(r.fold).toEqual(oneShot);
    expect(row()!.version).toBe(FOLD_VERSION);
  });
});
