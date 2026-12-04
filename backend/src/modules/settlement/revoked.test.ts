import { describe, expect, test } from 'bun:test';
import { ESTATE_INITIAL_TINYBAR, evaluateTriggers, planTurnover, type TriggerInput } from '../chapter/policy.ts';
import { planInners } from './batch.ts';
import { estateDistribution } from './close.ts';
import type { WaterfallClaim } from './waterfall.ts';

// Spec 10:21: a case whose turnover allowance was revoked still closes, paying out only what reached the estate.

const TRUSTEE = '0.0.10349667';
const OWNER = '0.0.10349727';
const PRICE = 250_000n; // $0.25 per HBAR
const HBAR = 100_000_000n;
const agent = { hbarBalance: 50n * HBAR, usdcBalance: 10_000_000n };
const claims: WaterfallClaim[] = [
  { id: 'c1', account: '0.0.11716752', cls: 'CUSTOMER', allowedMicro: 3_000_000n },
  { id: 'c2', account: '0.0.11716768', cls: 'SUPPLIER', allowedMicro: 12_000_000n },
];
const triggers = (hbarPresent: boolean, usdcPresent: boolean): TriggerInput => ({
  pulled: false,
  allowances: { hbarExpected: true, hbarPresent, usdcExpected: true, usdcPresent },
  petition: null,
  consent: null,
  runwayHours: 400,
  insolvent: false,
  heartbeatsCurrent: true,
  lastHeartbeatSec: 1_796_380_000,
  enrolledAtSec: 1_796_300_000,
  heartbeatEverySec: 600,
  nowSec: 1_796_380_100,
});

/** Turnover from the mirror allowances, then the close over what the estate actually holds. */
function closeAfterTurnover(hbarAllowance: bigint, usdcAllowance: bigint) {
  const pulled = planTurnover({ ...agent, hbarAllowance, usdcAllowance });
  const estate = { tinybarTotal: ESTATE_INITIAL_TINYBAR + pulled.tinybar, usdcMicro: pulled.usdcAtomic };
  const d = estateDistribution({ ...estate, floatCfg: ESTATE_INITIAL_TINYBAR, topupTinybar: 0n, microUsdPerHbar: PRICE, trustee: TRUSTEE, owner: OWNER, claims });
  const lines = d.owed.map((l) => ({ account: l.account, usdcMicro: l.usdcMicro, tinybar: l.tinybar }));
  const specs = planInners({ caseId: 'revoked', tag: 'test', lines, topupTinybar: 0n });
  const out = { usdc: d.owed.reduce((s, l) => s + l.usdcMicro, 0n), tinybar: d.owed.reduce((s, l) => s + l.tinybar, 0n) };
  return { pulled, estate, d, specs, out };
}

describe('revoked turnover allowance', () => {
  test('a revoked allowance is the REVOKED trigger, ahead of everything else', () => {
    expect(evaluateTriggers(triggers(false, true))).toMatchObject({ trigger: 'REVOKED', reasons: ['HBAR allowance to trustee no longer on mirror'] });
    expect(evaluateTriggers(triggers(false, false)).reasons[0]).toBe('HBAR and USDC allowance to trustee no longer on mirror');
  });

  test('HBAR revoked, USDC kept: only the USDC is pulled and exactly that is distributed', () => {
    const r = closeAfterTurnover(0n, 25_000_000n);
    expect(r.pulled).toEqual({ tinybar: 0n, usdcAtomic: 10_000_000n });
    // Payouts equal the estate: all USDC pulled, and the HBAR is only the trustee's float coming back.
    expect(r.out).toEqual({ usdc: r.estate.usdcMicro, tinybar: r.estate.tinybarTotal });
    expect(r.d.owed.filter((l) => l.tinybar > 0n).map((l) => [l.account, l.role])).toEqual([[TRUSTEE, 'FLOAT']]);
    // $10 estate: $0.50 fee, customer paid in full, supplier short, owner nothing.
    const by = Object.fromEntries(r.d.owed.map((l) => [l.claimId ?? l.role, l.usdcMicro]));
    expect(by).toMatchObject({ FEE: 500_000n, c1: 3_000_000n, c2: 6_500_000n });
    expect(r.d.owed.some((l) => l.role === 'OWNER')).toBe(false);
    expect(r.specs.length).toBeGreaterThan(0);
  });

  test('both revoked: nothing is pulled, the agent keeps its funds, the case still closes', () => {
    const r = closeAfterTurnover(0n, 0n);
    expect(r.pulled).toEqual({ tinybar: 0n, usdcAtomic: 0n });
    expect(r.d.result.estateMicro).toBe(0n);
    expect(r.d.result.feeMicro).toBe(0n);
    // Every claim stays unpaid on the record; the only movement is the float back to TRUSTEE.
    expect(r.d.owed.map((l) => [l.account, l.role, l.usdcMicro, l.tinybar])).toEqual([[TRUSTEE, 'FLOAT', 0n, ESTATE_INITIAL_TINYBAR]]);
    expect(r.specs.map((s) => s.kind)).toEqual(['PAYOUT']);
  });

  test('allowance cut below the balance: the pull stops at the allowance, never more', () => {
    const r = closeAfterTurnover(4n * HBAR, 0n);
    expect(r.pulled.tinybar).toBe(4n * HBAR);
    expect(r.out.tinybar).toBe(ESTATE_INITIAL_TINYBAR + 4n * HBAR);
    expect(r.d.result.estateMicro).toBe(1_000_000n);
  });
});
