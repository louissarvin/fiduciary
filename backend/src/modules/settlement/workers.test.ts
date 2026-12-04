import { describe, expect, test } from 'bun:test';
import { Prisma } from '../../lib/prisma.ts';
import { rotating } from '../chapter/workers.ts';
import { AUCTIONEER_WHERE, CLOSER_WHERE, afterCursor } from './workers.ts';

type Row = { id: string; status: string; chapter: string | null; auction: unknown; closeResult: unknown };
type Where = Record<string, unknown>;

// Postgres `#>`: a missing key or index is SQL NULL.
const atPath = (v: unknown, path: string[]) =>
  path.reduce<unknown>((o, k) => (o !== null && typeof o === 'object' ? (o as Record<string, unknown>)[k] : undefined), v);

// Evaluates the subset of Prisma where syntax the worker filters use: OR, AND, `in`, `gt`, Json path equals/lt (AnyNull too), scalar equals.
function matches(w: Where, r: Row): boolean {
  return Object.entries(w).every(([k, v]) => {
    if (k === 'OR') return (v as Where[]).some((x) => matches(x, r));
    if (k === 'AND') return (v as Where[]).every((x) => matches(x, r));
    const f = r[k as keyof Row];
    const c = v as { in?: unknown[]; path?: string[]; equals?: unknown; lt?: number; gt?: string };
    if (c && typeof c === 'object' && c.in) return c.in.includes(f);
    if (c && typeof c === 'object' && c.gt !== undefined) return typeof f === 'string' && f > c.gt;
    if (c && typeof c === 'object' && c.path) {
      const at = atPath(f, c.path);
      if (c.equals === Prisma.AnyNull) return at === undefined || at === null;
      if (c.lt !== undefined) return typeof at === 'number' && at < c.lt;
      return at === c.equals;
    }
    return f === v;
  });
}

let seq = 0;
const row = (status: string, extra: Partial<Row> = {}): Row => ({ id: `c${String(seq++).padStart(4, '0')}`, status, chapter: null, auction: null, closeResult: null, ...extra });
const failed = (n: number) => ({ phase: 'FAILED', attempts: Array.from({ length: n }, () => ({ outerId: null, status: 'X', at: 't' })) });

describe('settlement worker filters', () => {
  test('finished closes cannot starve new cases', () => {
    const done = Array.from({ length: 150 }, () => row('CLOSED', { chapter: '7', closeResult: { phase: 'DONE' } }));
    const fresh = row('DECIDED', { chapter: '7' });
    const picked = [...done, fresh].filter((r) => matches(CLOSER_WHERE, r));
    expect(picked).toEqual([fresh]);
  });

  test('closer selects exactly the rows it acts on', () => {
    const yes = [
      row('CLOSED', { closeResult: { phase: 'FINALIZING' } }),
      row('DECIDED', { chapter: '7' }),
      row('DECIDED', { chapter: '7', closeResult: failed(2) }),
      row('AUCTION', { auction: { phase: 'SETTLED' } }),
      row('CONSENT'),
      row('CLOSING'),
      // Past the cap but CLOSING: an admin retry is in flight and must be reconciled.
      row('CLOSING', { closeResult: { ...failed(3), phase: 'SUBMITTED' } })
    ];
    const no = [
      row('CLOSED', { closeResult: { phase: 'DONE' } }),
      row('CLOSED'),
      row('DECIDED', { chapter: '11' }),
      row('AUCTION', { auction: { phase: 'LIVE' } }),
      row('RULED')
    ];
    expect(yes.filter((r) => !matches(CLOSER_WHERE, r))).toEqual([]);
    expect(no.filter((r) => matches(CLOSER_WHERE, r))).toEqual([]);
  });

  test('closes that failed MAX_CLOSE_ATTEMPTS times are left for an admin', () => {
    const exhausted = [
      row('DECIDED', { chapter: '7', closeResult: failed(3) }),
      row('AUCTION', { auction: { phase: 'SETTLED' }, closeResult: failed(4) }),
      row('CONSENT', { closeResult: failed(3) })
    ];
    expect(exhausted.filter((r) => matches(CLOSER_WHERE, r))).toEqual([]);
  });

  test('auctioneer skips settled auctions', () => {
    for (const p of ['CREATING', 'LIVE', 'SETTLING']) expect(matches(AUCTIONEER_WHERE, row('AUCTION', { auction: { phase: p } }))).toBe(true);
    expect(matches(AUCTIONEER_WHERE, row('DECIDED', { chapter: '11' }))).toBe(true);
    expect(matches(AUCTIONEER_WHERE, row('AUCTION', { auction: { phase: 'SETTLED' } }))).toBe(false);
    expect(matches(AUCTIONEER_WHERE, row('DECIDED', { chapter: '7' }))).toBe(false);
  });

  test('auctioneer drops creates that used up their attempts', () => {
    expect(matches(AUCTIONEER_WHERE, row('AUCTION', { auction: { phase: 'CREATING', attempts: 2 } }))).toBe(true);
    expect(matches(AUCTIONEER_WHERE, row('AUCTION', { auction: { phase: 'CREATING', attempts: 3 } }))).toBe(false);
    expect(matches(AUCTIONEER_WHERE, row('AUCTION', { auction: { phase: 'CREATING', attempts: 9 } }))).toBe(false);
  });
});

describe('settlement worker rotation', () => {
  // In-memory stand-in for findMany(where: afterCursor(...), orderBy id, take).
  const pager = (rows: Row[], where: Where) => async (after: string | undefined, take: number) =>
    rows.filter((r) => matches(afterCursor(where, after) as Where, r)).sort((a, b) => (a.id < b.id ? -1 : 1)).slice(0, take);

  test('20 stuck settles cannot starve a newer case', async () => {
    const stuck = Array.from({ length: 20 }, () => row('AUCTION', { auction: { phase: 'SETTLING' } }));
    const exhausted = Array.from({ length: 30 }, () => row('AUCTION', { auction: { phase: 'CREATING', attempts: 3 } }));
    const fresh = row('DECIDED', { chapter: '11' });
    const next = rotating(20, pager([...stuck, ...exhausted, fresh], AUCTIONEER_WHERE));
    const seen = new Set<string>();
    for (let tick = 0; tick < 2; tick++) for (const r of await next()) seen.add(r.id);
    expect(seen.has(fresh.id)).toBe(true);
    expect(exhausted.some((r) => seen.has(r.id))).toBe(false);
  });

  test('100 unanswered consents cannot starve a newer close', async () => {
    const waiting = Array.from({ length: 100 }, () => row('CONSENT'));
    const fresh = row('DECIDED', { chapter: '7' });
    const next = rotating(100, pager([...waiting, fresh], CLOSER_WHERE));
    const first = await next();
    const second = await next();
    expect(first.some((r) => r.id === fresh.id)).toBe(false);
    expect(second.map((r) => r.id)).toEqual([fresh.id]);
  });
});
