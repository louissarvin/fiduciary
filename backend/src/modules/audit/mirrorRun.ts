import { mirror } from '../../lib/hedera/mirror.ts';

/** One audit's view of the mirror: memoizes GETs (the tracer revisits accounts) and counts calls. */
export class MirrorRun {
  calls = 0;
  hits = 0;
  private cache = new Map<string, Promise<unknown>>();

  get<T>(path: string): Promise<T | null> {
    const hit = this.cache.get(path);
    if (hit) {
      this.hits++;
      return hit as Promise<T | null>;
    }
    const p = this.fresh<T>(path);
    this.cache.set(path, p);
    p.catch(() => this.cache.delete(path));
    return p;
  }

  /** Uncached GET, for values that move during the run (live balances). */
  fresh<T>(path: string): Promise<T | null> {
    this.calls++;
    return mirror<T>(path);
  }

  /** Follows `links.next` until null; testnet serves time slices, so an empty page is not the end. */
  async *pages<T>(path: string, key: string, maxPages = 100): AsyncGenerator<T> {
    let next: string | null = path;
    for (let n = 0; next && n < maxPages; n++) {
      const body: (Record<string, unknown> & { links?: { next: string | null } }) | null = await this.get(next);
      if (!body) return;
      for (const item of (body[key] as T[] | undefined) ?? []) yield item;
      next = body.links?.next ?? null;
    }
  }
}
