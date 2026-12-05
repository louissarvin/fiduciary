/** Pure accounting rules shared by the heartbeat, the server and the tests. All amounts in tinybars. */

// Reported when nothing is burning, so the field stays a finite JSON number.
export const RUNWAY_CAP_HOURS = 1_000_000;

export type Position = { cashAtomic: bigint; prepaidAtomic: bigint; payablesAtomic: bigint; burnPerDayAtomic: bigint };

export function runway(p: Position) {
  const freeAtomic = p.cashAtomic - p.prepaidAtomic - p.payablesAtomic;
  let runwayHours: number;
  if (freeAtomic <= 0n) runwayHours = 0;
  else if (p.burnPerDayAtomic <= 0n) runwayHours = RUNWAY_CAP_HOURS;
  else runwayHours = Math.min(RUNWAY_CAP_HOURS, Number((freeAtomic * 2400n) / p.burnPerDayAtomic) / 100);
  return { freeAtomic, runwayHours };
}

/** Rule, not model: cash short of what is owed, or runway under the threshold. */
export function petitionReason(p: Position, thresholdHours: number): string | null {
  const { freeAtomic, runwayHours } = runway(p);
  if (freeAtomic < 0n)
    return `Insolvent: cash ${p.cashAtomic} tinybar is below prepaid credits ${p.prepaidAtomic} plus payables ${p.payablesAtomic}`;
  if (runwayHours < thresholdHours) return `Runway ${runwayHours} h is below ${thresholdHours} h at burn ${p.burnPerDayAtomic} tinybar/day`;
  return null;
}

/** Tinybar for a USD-cent price at the mirror rate, rounded up (same formula as the backend). */
export function tinybarForCents(cents: bigint, rate: { cent_equivalent: number; hbar_equivalent: number }) {
  const num = cents * BigInt(rate.hbar_equivalent) * 100_000_000n;
  const den = BigInt(rate.cent_equivalent);
  return (num + den - 1n) / den;
}

/** Trailing 24 h burn: costs and supplier invoices accrued in the window. */
export function burnPerDay(rows: { type: string; amountAtomic: string; createdMs: number }[], nowMs: number) {
  const since = nowMs - 86_400_000;
  return rows
    .filter((r) => (r.type === 'COST' || r.type === 'PAYABLE') && r.createdMs >= since)
    .reduce((s, r) => s + BigInt(r.amountAtomic), 0n);
}
