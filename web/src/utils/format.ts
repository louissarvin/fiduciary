const usd = (dp: number) =>
  new Intl.NumberFormat('en-US', {
    style: 'currency',
    currency: 'USD',
    minimumFractionDigits: dp,
    maximumFractionDigits: dp,
  })
const usd2 = usd(2)
const usd4 = usd(4)

const toNumber = (v: string | number | null | undefined): number | null => {
  if (v === null || v === undefined || v === '') return null
  const n = typeof v === 'number' ? v : Number(v)
  return Number.isFinite(n) ? n : null
}

/** Micro-USD (6 decimals) as a dollar string. */
export function formatUsdMicro(
  micro: string | number | null | undefined,
  precise = false,
): string {
  const n = toNumber(micro)
  if (n === null) return 'n/a'
  return (precise ? usd4 : usd2).format(n / 1e6)
}

export function formatHbar(
  tinybar: string | number | null | undefined,
): string {
  const n = toNumber(tinybar)
  if (n === null) return 'n/a'
  return `${(n / 1e8).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 4 })} HBAR`
}

export function formatUsdc(micro: string | number | null | undefined): string {
  const n = toNumber(micro)
  if (n === null) return 'n/a'
  return `${(n / 1e6).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 6 })} USDC`
}

export function formatPct(v: number | null | undefined, dp = 0): string {
  return v === null || v === undefined ? 'n/a' : `${v.toFixed(dp)}%`
}

export function formatDateTime(iso: string | null | undefined): string {
  if (!iso) return 'n/a'
  const d = new Date(iso)
  if (Number.isNaN(d.getTime())) return 'n/a'
  return `${d.toISOString().slice(0, 16).replace('T', ' ')} UTC`
}

/** Hedera consensus timestamp "secs.nanos" as ISO. */
export function consensusToIso(ts: string | null | undefined): string | null {
  const secs = Number((ts ?? '').split('.')[0])
  return Number.isFinite(secs) && secs > 0
    ? new Date(secs * 1000).toISOString()
    : null
}

export function truncateMiddle(s: string, head = 8, tail = 6): string {
  return s.length <= head + tail + 1
    ? s
    : `${s.slice(0, head)}…${s.slice(-tail)}`
}

/** SCREAMING_CASE code to lower-case words. */
export const humanize = (code: string) => code.toLowerCase().replace(/_/g, ' ')

/** Finding and evidence codes as short labels, e.g. RELATED_SHARE_GE_50 becomes "related share at least 50%". */
export const codeLabel = (code: string) =>
  humanize(code).replace(/ ge (\d+)$/, ' at least $1%')
