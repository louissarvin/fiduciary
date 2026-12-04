/**
 * Per-key single-flight cache, bounded as an LRU. Concurrent callers for one key share the in-flight load;
 * only values passing `keep` are stored, for `ttlMs` (default: until evicted).
 */
export function keyedCache<K, V>(load: (key: K) => Promise<V>, opts: { max: number; ttlMs?: number; keep?: (v: V) => boolean; now?: () => number }) {
  const { max, ttlMs = Infinity, keep = () => true, now = Date.now } = opts;
  const hits = new Map<K, { value: V; at: number }>();
  const inflight = new Map<K, Promise<V>>();

  const get = (key: K): Promise<V> => {
    const hit = hits.get(key);
    if (hit && now() - hit.at < ttlMs) {
      // Re-insert so Map order tracks recency.
      hits.delete(key);
      hits.set(key, hit);
      return Promise.resolve(hit.value);
    }
    if (hit) hits.delete(key);
    const pending = inflight.get(key);
    if (pending) return pending;
    const p = load(key)
      .then((value) => {
        if (keep(value)) {
          hits.set(key, { value, at: now() });
          if (hits.size > max) hits.delete(hits.keys().next().value as K);
        }
        return value;
      })
      .finally(() => inflight.delete(key));
    inflight.set(key, p);
    return p;
  };
  return Object.assign(get, { size: () => hits.size, clear: () => hits.clear() });
}
