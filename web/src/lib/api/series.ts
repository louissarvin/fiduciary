import type { Auction } from './schemas'

export type Point = { block: string; price: number }

/** Chart series: API history first, then the latest snapshot if it is newer. Bad prices are dropped. */
export function priceSeries(
  a: Pick<Auction, 'history' | 'latest'>,
): Array<Point> {
  const rows = [...(a.history ?? []), ...(a.latest ? [a.latest] : [])]
  const seen = new Set<string>()
  const out: Array<Point> = []
  for (const r of rows) {
    const price = Number(r.priceUsdcPerShare)
    if (!Number.isFinite(price) || seen.has(r.block)) continue
    seen.add(r.block)
    out.push({ block: r.block, price })
  }
  return out.slice(-500)
}
