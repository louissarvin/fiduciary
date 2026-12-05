const DECIMAL = /^(0|[1-9]\d{0,18})(?:\.(\d+))?$/;

/** "1.5" with 8 decimals -> 150000000n. Rejects signs, exponents and excess precision. */
export function toAtomic(amount: string, decimals: number): bigint {
  const m = DECIMAL.exec(amount.trim());
  if (!m) throw new Error(`"${amount}" is not a plain decimal number`);
  const frac = m[2] ?? '';
  if (frac.length > decimals) throw new Error(`"${amount}" has more than ${decimals} decimal places`);
  return BigInt(m[1]!) * 10n ** BigInt(decimals) + BigInt(frac.padEnd(decimals, '0') || '0');
}

/** 150000000n with 8 decimals -> "1.5". */
export function fromAtomic(atomic: bigint, decimals: number): string {
  const neg = atomic < 0n;
  const a = neg ? -atomic : atomic;
  const base = 10n ** BigInt(decimals);
  const frac = (a % base).toString().padStart(decimals, '0').replace(/0+$/, '');
  return `${neg ? '-' : ''}${a / base}${frac ? `.${frac}` : ''}`;
}

/** For zod refinements, which still run after a failed regex. */
export function isPositiveDecimal(amount: string, decimals: number): boolean {
  try {
    return toAtomic(amount, decimals) > 0n;
  } catch {
    return false;
  }
}

export const ceilDiv = (n: bigint, d: bigint) => (n + d - 1n) / d;

export const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
