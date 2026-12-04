import { prisma } from '../prisma.ts';
import { mirror, type TopicMessage } from './mirror.ts';

const TS = /^(\d{1,12})(?:\.(\d{1,9}))?$/;

/** Consensus timestamp as nanoseconds, so comparisons do not depend on string width. */
export const tsNanos = (ts: string): bigint => {
  const m = TS.exec(ts);
  if (!m) throw new Error(`bad consensus timestamp ${ts.slice(0, 40)}`);
  return BigInt(m[1]!) * 1_000_000_000n + BigInt((m[2] ?? '0').padEnd(9, '0'));
};
export const maxTs = (a: string, b: string) => (tsNanos(b) > tsNanos(a) ? b : a);

/** The `timestamp=gt:` bound of a mirror next link: everything at or before it has been served. */
export function nextLinkFloor(next: string | null): string | null {
  if (!next) return null;
  let floor: string | null = null;
  for (const [k, v] of new URLSearchParams(next.split('?')[1] ?? '')) {
    if (k !== 'timestamp' || !v.startsWith('gt:')) continue;
    const ts = v.slice(3);
    if (TS.test(ts)) floor = floor ? maxTs(floor, ts) : ts;
  }
  return floor;
}

export type ScanPage = { messages: TopicMessage[]; next: string | null };
export type ScanResult = { pages: number; messages: number; caughtUp: boolean; lastTs: string };
export type ScanStore = {
  load(topicId: string): Promise<string | null>;
  save(topicId: string, lastTs: string, caughtUp: boolean): Promise<void>;
};

export const dbCursor: ScanStore = {
  load: async (topicId) => (await prisma.scanCursor.findUnique({ where: { topicId } }))?.lastTs ?? null,
  save: async (topicId, lastTs, caughtUp) => {
    const at = caughtUp ? { caughtUpAt: new Date() } : {};
    await prisma.scanCursor.upsert({ where: { topicId }, create: { topicId, lastTs, ...at }, update: { lastTs, ...at } });
  },
};

const fetchPage = async (path: string): Promise<ScanPage | null> => {
  const body = await mirror<{ messages?: TopicMessage[]; links?: { next: string | null } }>(path);
  return body && { messages: body.messages ?? [], next: body.links?.next ?? null };
};

/**
 * Reads a topic forward from its persisted cursor, at most `maxPages` per call. The cursor moves past
 * every page whether or not anything matched, so junk messages cost one read each and never rewind
 * the scan. `onPage` must be idempotent: a crash between it and the cursor save replays that page.
 */
export async function scanTopic(
  topicId: string,
  opts: { maxPages: number; initialTs: () => Promise<string>; onPage: (msgs: TopicMessage[]) => Promise<void>; store?: ScanStore; fetch?: (path: string) => Promise<ScanPage | null> },
): Promise<ScanResult> {
  const store = opts.store ?? dbCursor;
  const get = opts.fetch ?? fetchPage;
  let cursor = (await store.load(topicId)) ?? (await opts.initialTs());
  let next: string | null = `/api/v1/topics/${topicId}/messages?order=asc&limit=100&timestamp=gt:${cursor}`;
  let pages = 0;
  let messages = 0;
  while (next && pages < opts.maxPages) {
    const page = await get(next);
    pages++;
    // Unknown topic: never report it as current.
    if (!page) return { pages, messages, caughtUp: false, lastTs: cursor };
    if (page.messages.length) await opts.onPage(page.messages);
    messages += page.messages.length;
    let end = cursor;
    for (const m of page.messages) end = maxTs(end, m.consensus_timestamp);
    const floor = nextLinkFloor(page.next);
    if (floor) end = maxTs(end, floor);
    next = page.next;
    if (end !== cursor || !next) {
      cursor = end;
      await store.save(topicId, cursor, !next);
    }
  }
  return { pages, messages, caughtUp: !next, lastTs: cursor };
}

/** True when the topic's scan reached the mirror head within `maxLagSec`. */
export async function scanIsCurrent(topicId: string, maxLagSec: number, now = Date.now()) {
  const row = await prisma.scanCursor.findUnique({ where: { topicId }, select: { caughtUpAt: true } });
  return !!row?.caughtUpAt && now - row.caughtUpAt.getTime() <= maxLagSec * 1000;
}
