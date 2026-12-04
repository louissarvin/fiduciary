import { describe, expect, test } from 'bun:test';
import { rotating } from './workers.ts';

const ids = Array.from({ length: 7 }, (_, i) => ({ id: `r${i}` }));
const page = async (after: string | undefined, take: number) => ids.filter((r) => !after || r.id > after).slice(0, take);

describe('rotating', () => {
  test('reaches rows past the cap, then wraps', async () => {
    const next = rotating(3, page);
    const seen = [];
    for (let i = 0; i < 4; i++) seen.push((await next()).map((r) => r.id));
    expect(seen).toEqual([['r0', 'r1', 'r2'], ['r3', 'r4', 'r5'], ['r6'], ['r0', 'r1', 'r2']]);
  });

  test('an exact final page wraps without an empty tick', async () => {
    const next = rotating(7, page);
    expect((await next()).length).toBe(7);
    expect((await next()).length).toBe(7);
  });

  test('under the cap every tick sees every row', async () => {
    const next = rotating(10, page);
    expect((await next()).length).toBe(7);
    expect((await next()).length).toBe(7);
  });
});
