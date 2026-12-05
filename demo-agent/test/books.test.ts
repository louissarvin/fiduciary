import { describe, expect, test } from 'bun:test';
import { burnPerDay, petitionReason, runway, RUNWAY_CAP_HOURS, tinybarForCents } from '../src/books.ts';

const HB = 100_000_000n;

describe('runway', () => {
  test('free cash over daily burn, in hours, 2 dp', () => {
    const r = runway({ cashAtomic: 1000n * HB, prepaidAtomic: 30n * HB, payablesAtomic: 12n * HB, burnPerDayAtomic: 17n * HB });
    expect(r.freeAtomic).toBe(958n * HB);
    expect(r.runwayHours).toBe(1352.47);
  });
  test('no burn caps instead of Infinity', () => {
    expect(runway({ cashAtomic: HB, prepaidAtomic: 0n, payablesAtomic: 0n, burnPerDayAtomic: 0n }).runwayHours).toBe(RUNWAY_CAP_HOURS);
  });
  test('owed more than held is zero runway', () => {
    const r = runway({ cashAtomic: 15n * HB, prepaidAtomic: 29n * HB, payablesAtomic: 12n * HB, burnPerDayAtomic: HB });
    expect(r.freeAtomic).toBe(-26n * HB);
    expect(r.runwayHours).toBe(0);
  });
});

describe('petition rule', () => {
  test('insolvent when cash is below prepaid plus payables', () => {
    expect(petitionReason({ cashAtomic: 15n * HB, prepaidAtomic: 29n * HB, payablesAtomic: 12n * HB, burnPerDayAtomic: 0n }, 12)).toStartWith('Insolvent');
  });
  test('short runway', () => {
    // free 10 HBAR at 24 HBAR/day = 10 h
    expect(petitionReason({ cashAtomic: 50n * HB, prepaidAtomic: 30n * HB, payablesAtomic: 10n * HB, burnPerDayAtomic: 24n * HB }, 12)).toStartWith('Runway 10 h');
  });
  test('healthy files nothing', () => {
    expect(petitionReason({ cashAtomic: 1000n * HB, prepaidAtomic: 30n * HB, payablesAtomic: 12n * HB, burnPerDayAtomic: 17n * HB }, 12)).toBeNull();
  });
});

test('tinybar for cents rounds up at the network rate', () => {
  // 1 HBAR = 5.2 cents (hbar_equivalent 30000, cent_equivalent 156000)
  expect(tinybarForCents(100n, { hbar_equivalent: 30_000, cent_equivalent: 156_000 })).toBe(1923076924n);
  expect(tinybarForCents(10n, { hbar_equivalent: 1, cent_equivalent: 10 })).toBe(HB);
});

test('burn counts COST and PAYABLE in the trailing 24 h only', () => {
  const now = Date.UTC(2026, 11, 5);
  const rows = [
    { type: 'COST', amountAtomic: '100', createdMs: now - 1000 },
    { type: 'PAYABLE', amountAtomic: '50', createdMs: now - 86_000_000 },
    { type: 'PAYABLE', amountAtomic: '999', createdMs: now - 86_500_000 },
    { type: 'REVENUE', amountAtomic: '7', createdMs: now },
  ];
  expect(burnPerDay(rows, now)).toBe(150n);
});
