/** Decimal string ("12.5") to atomic units as a digit string, or null if malformed, zero or too precise. */
export function toAtomic(decimal: string, decimals: number): string | null {
  const m = /^(\d{1,15})(?:\.(\d{1,18}))?$/.exec(decimal.trim())
  if (!m) return null
  const frac = m.at(2) ?? ''
  if (frac.length > decimals) return null
  const atomic =
    BigInt(m[1]) * 10n ** BigInt(decimals) +
    BigInt(frac.padEnd(decimals, '0') || '0')
  return atomic > 0n ? atomic.toString() : null
}

/** Atomic units to a decimal string without float rounding. */
export function fromAtomic(atomic: bigint, decimals: number): string {
  const base = 10n ** BigInt(decimals)
  const frac = (atomic % base)
    .toString()
    .padStart(decimals, '0')
    .replace(/0+$/, '')
  return `${atomic / base}${frac ? `.${frac}` : ''}`
}
