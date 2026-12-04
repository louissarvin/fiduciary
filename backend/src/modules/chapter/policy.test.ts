import { describe, expect, test } from 'bun:test';
import { evaluateTriggers, isNoticeConsent, isPetitionConsent, overlapSec, parseHeartbeat, planTurnover, premortemRisk, recordTick, type TriggerInput } from './policy.ts';

const NOW = 1_800_000_000;
const healthy: TriggerInput = {
  nowSec: NOW,
  heartbeatEverySec: 600,
  enrolledAtSec: NOW - 86_400,
  lastHeartbeatSec: NOW - 300,
  heartbeatsCurrent: true,
  allowances: { hbarExpected: true, usdcExpected: true, hbarPresent: true, usdcPresent: true },
  pulled: false,
  petition: null,
  consent: null,
  runwayHours: 48,
  insolvent: false,
};

describe('evaluateTriggers', () => {
  const cases: [string, Partial<TriggerInput>, string | null, boolean?][] = [
    ['healthy agent', {}, null],
    ['USDC allowance revoked', { allowances: { ...healthy.allowances, usdcPresent: false } }, 'REVOKED'],
    ['HBAR row gone after our own pull is not revocation', { allowances: { ...healthy.allowances, hbarPresent: false }, pulled: true }, null],
    ['USDC never approved, missing row is fine', { allowances: { ...healthy.allowances, usdcExpected: false, usdcPresent: false } }, null],
    ['revocation beats petition', { allowances: { ...healthy.allowances, hbarPresent: false }, petition: { tsSec: NOW - 60, hcsSeq: 9 }, consent: { tsSec: NOW - 30, txId: 'x' } }, 'REVOKED'],
    ['petition with owner consent', { petition: { tsSec: NOW - 60, hcsSeq: 9 }, consent: { tsSec: NOW - 30, txId: 'x' } }, 'VOLUNTARY'],
    ['petition without consent waits', { petition: { tsSec: NOW - 60, hcsSeq: 9 } }, null, true],
    ['consent older than petition does not count', { petition: { tsSec: NOW - 60, hcsSeq: 9 }, consent: { tsSec: NOW - 120, txId: 'x' } }, null],
    ['runway below 12h', { runwayHours: 11.5 }, 'INSOLVENT'],
    ['runway exactly 12h is fine', { runwayHours: 12 }, null],
    ['free cash below liabilities', { insolvent: true }, 'INSOLVENT'],
    ['petition pending but insolvent opens anyway', { petition: { tsSec: NOW - 60, hcsSeq: 9 }, runwayHours: 2 }, 'INSOLVENT', true],
    ['three missed heartbeats only issue a notice', { lastHeartbeatSec: NOW - 1801 }, null],
    ['exactly three intervals is still alive', { lastHeartbeatSec: NOW - 1800 }, null],
    ['never beat, enrolled long ago only issues a notice', { lastHeartbeatSec: null }, null],
    ['never beat, enrolled just now', { lastHeartbeatSec: null, enrolledAtSec: NOW - 60 }, null],
    ['unknown runway does not trigger', { runwayHours: null }, null],
    ['silence is not proven while the heartbeat scan lags', { lastHeartbeatSec: NOW - 100_000, heartbeatsCurrent: false }, null],
    ['lagging scan still opens INSOLVENT', { lastHeartbeatSec: NOW - 100_000, heartbeatsCurrent: false, runwayHours: 2 }, 'INSOLVENT'],
    ['lagging scan still honours revocation', { heartbeatsCurrent: false, allowances: { ...healthy.allowances, hbarPresent: false } }, 'REVOKED'],
  ];
  for (const [name, patch, want, awaiting] of cases) {
    test(name, () => {
      const r = evaluateTriggers({ ...healthy, ...patch });
      expect(r.trigger).toBe(want as never);
      if (awaiting !== undefined) expect(r.awaitingConsent).toBe(awaiting);
      if (want) expect(r.reasons.length).toBeGreaterThan(0);
    });
  }
});

describe('missed-heartbeat notice', () => {
  const GRACE = 86_400;
  const AT = NOW - 3_600;
  const silent = { lastHeartbeatSec: AT - 1_801 };
  const notice = (patch: Partial<NonNullable<TriggerInput['notice']>> = {}) => ({ notice: { atSec: AT, graceSec: GRACE, consent: null, ...patch } });
  const afterGrace = { nowSec: AT + GRACE + 60 };
  const run = (patch: Partial<TriggerInput>) => evaluateTriggers({ ...healthy, ...patch });

  test('solvent agent misses heartbeats: NOTICE, no case', () => {
    const r = run({ lastHeartbeatSec: NOW - 1_801 });
    expect(r).toMatchObject({ trigger: null, notice: 'ISSUE' });
    expect(r.reasons[0]).toContain('no heartbeat for 1801s');
  });
  test('the live incident: 3 x 600 s missed with 190 h runway stays a notice', () => {
    expect(run({ lastHeartbeatSec: NOW - 2_640, runwayHours: 190 })).toMatchObject({ trigger: null, notice: 'ISSUE' });
  });
  test('scan lag guard still applies before a notice', () => {
    expect(run({ lastHeartbeatSec: NOW - 100_000, heartbeatsCurrent: false })).toMatchObject({ trigger: null, notice: null });
  });
  test('heartbeat after the notice returns the agent to ACTIVE', () => {
    expect(run({ ...notice(), lastHeartbeatSec: AT + 5 })).toMatchObject({ trigger: null, notice: 'LIFT' });
    expect(run({ ...notice(), ...afterGrace, lastHeartbeatSec: AT + GRACE })).toMatchObject({ trigger: null, notice: 'LIFT' });
  });
  test('heartbeat seen while the scan lags still lifts', () => {
    expect(run({ ...notice(), lastHeartbeatSec: AT + 5, heartbeatsCurrent: false }).notice).toBe('LIFT');
  });
  test('within grace the notice holds', () => {
    expect(run({ ...notice(), ...silent })).toMatchObject({ trigger: null, notice: 'HOLD', awaitingConsent: false });
  });
  test('grace expired, solvent, no consent: stays in NOTICE awaiting the owner', () => {
    const r = run({ ...notice(), ...silent, ...afterGrace });
    expect(r).toMatchObject({ trigger: null, notice: 'HOLD', awaitingConsent: true });
    expect(r.reasons).toContain('solvent; awaiting owner consent');
  });
  test('grace expired, solvent, owner consent: case', () => {
    const r = run({ ...notice({ consent: { tsSec: AT + 100, txId: 'c' } }), ...silent, ...afterGrace });
    expect(r).toMatchObject({ trigger: 'MISSED_HEARTBEATS', notice: null });
  });
  test('consent older than the notice does not count', () => {
    expect(run({ ...notice({ consent: { tsSec: AT - 1, txId: 'c' } }), ...silent, ...afterGrace }).trigger).toBeNull();
  });
  test('grace expired and insolvent: case as MISSED_HEARTBEATS without consent', () => {
    const r = run({ ...notice(), ...silent, ...afterGrace, insolvent: true });
    expect(r.trigger).toBe('MISSED_HEARTBEATS');
    expect(r.reasons).toContain('free cash below prepaid liability plus payables');
    expect(run({ ...notice(), ...silent, ...afterGrace, runwayHours: 3 }).trigger).toBe('MISSED_HEARTBEATS');
  });
  test('insolvency and revocation during grace stay immediate', () => {
    expect(run({ ...notice(), ...silent, insolvent: true }).trigger).toBe('INSOLVENT');
    expect(run({ ...notice(), ...silent, allowances: { ...healthy.allowances, hbarPresent: false } }).trigger).toBe('REVOKED');
  });
  test('grace expired but scan lags: hold, never act on unproven silence', () => {
    expect(run({ ...notice({ consent: { tsSec: AT + 100, txId: 'c' } }), ...silent, ...afterGrace, heartbeatsCurrent: false })).toMatchObject({ trigger: null, notice: 'HOLD' });
  });
});

describe('worker downtime', () => {
  test('a gap over one interval is recorded; normal ticks are not', () => {
    expect(recordTick([], null, NOW, 600)).toEqual([]);
    expect(recordTick([], NOW - 60, NOW, 600)).toEqual([]);
    expect(recordTick([], NOW - 2_640, NOW, 600)).toEqual([{ fromSec: NOW - 2_640, toSec: NOW }]);
  });
  test('gaps are capped', () => {
    let g = recordTick([], 0, 1_000, 600);
    for (let i = 1; i < 40; i++) g = recordTick(g, i * 1_000, i * 1_000 + 700, 600);
    expect(g.length).toBe(32);
  });
  test('overlap counts only the part inside the window', () => {
    expect(overlapSec(100, 200, [{ fromSec: 50, toSec: 120 }, { fromSec: 190, toSec: 300 }])).toBe(30);
    expect(overlapSec(100, 200, [{ fromSec: 0, toSec: 50 }])).toBe(0);
  });
  test('worker-resume gap is not counted against the agent', () => {
    // Last beat 5 min before we slept 44 min; resuming must not read as 49 min of silence.
    const downtime = recordTick([], NOW - 2_640, NOW, 600);
    const r = evaluateTriggers({ ...healthy, lastHeartbeatSec: NOW - 2_940, downtime });
    expect(r).toMatchObject({ trigger: null, notice: null });
    expect(evaluateTriggers({ ...healthy, lastHeartbeatSec: NOW - 2_940 }).notice).toBe('ISSUE');
  });
  test('silence after resuming still counts', () => {
    const downtime = [{ fromSec: NOW - 5_000, toSec: NOW - 4_000 }];
    expect(evaluateTriggers({ ...healthy, lastHeartbeatSec: NOW - 5_500, downtime }).notice).toBe('ISSUE');
  });
});

describe('isNoticeConsent', () => {
  const A = '0.0.7000';
  test.each([
    ['decision form', { agent: A, decision: 'PETITION', approve: true }, true],
    ['tagged form', { t: 'CONSENT', agent: A }, true],
    ['names a petition number: belongs to that petition', { t: 'CONSENT', agent: A, petition: 5 }, false],
    ['other agent', { agent: '0.0.1', decision: 'PETITION', approve: true }, false],
    ['refusal', { t: 'CONSENT', agent: A, approve: false }, false],
    ['close consent', { caseId: 'c1', agent: A, decision: 'CLOSE', approve: true }, false],
  ] as const)('%s', (_n, body, want) => {
    expect(isNoticeConsent(body as Record<string, unknown>, A)).toBe(want);
  });
});

describe('planTurnover', () => {
  test('pulls balance minus float, capped by allowance', () => {
    expect(planTurnover({ hbarBalance: 1_000_000_000n, hbarAllowance: 500_000_000n, usdcBalance: 2_000_000n, usdcAllowance: 50_000_000n })).toEqual({ tinybar: 500_000_000n, usdcAtomic: 2_000_000n });
    expect(planTurnover({ hbarBalance: 300_000_000n, hbarAllowance: 10_000_000_000n, usdcBalance: 0n, usdcAllowance: 0n })).toEqual({ tinybar: 200_000_000n, usdcAtomic: 0n });
  });
  test('never negative when balance is below the float', () => {
    expect(planTurnover({ hbarBalance: 50_000_000n, hbarAllowance: 10n ** 12n, usdcBalance: 5n, usdcAllowance: 0n })).toEqual({ tinybar: 0n, usdcAtomic: 0n });
  });
});

describe('premortemRisk', () => {
  test.each([
    [{ runwayHours: 100, freeCashAtomic: 10n, owedAtomic: 0n, foreignOrInvalid: 0 }, 'LOW'],
    [{ runwayHours: null, freeCashAtomic: -1n, owedAtomic: 5n, foreignOrInvalid: 0 }, 'HIGH'],
    [{ runwayHours: 6, freeCashAtomic: 100n, owedAtomic: 0n, foreignOrInvalid: 0 }, 'HIGH'],
    [{ runwayHours: 24, freeCashAtomic: 100n, owedAtomic: 0n, foreignOrInvalid: 0 }, 'MEDIUM'],
    [{ runwayHours: 100, freeCashAtomic: 10n, owedAtomic: 100n, foreignOrInvalid: 0 }, 'MEDIUM'],
    [{ runwayHours: 100, freeCashAtomic: 100n, owedAtomic: 100n, foreignOrInvalid: 2 }, 'MEDIUM'],
  ] as const)('case %# -> %s', (input, want) => {
    expect(premortemRisk(input)).toBe(want);
  });
});

describe('parseHeartbeat', () => {
  const P = '0.0.7000';
  test.each([
    ['research/19 shape', { t: 'HB', a: P, n: 3, runwayHours: 40 }, 40],
    ['spec 01 shape (Haiku Desk)', { agent: P, seq: 7, runwayHours: 12.5 }, 12.5],
    ['no agent named, payer suffices', { runwayHours: 5 }, 5],
    ['missing runway', { agent: P, seq: 1 }, null],
    ['negative runway ignored', { agent: P, runwayHours: -1 }, null],
  ] as const)('%s', (_n, body, want) => {
    expect(parseHeartbeat(body as Record<string, unknown>, P)).toEqual({ runwayHours: want });
  });
  test('spoof: names another agent than the payer', () => {
    expect(parseHeartbeat({ agent: '0.0.9999', runwayHours: 99 }, P)).toBeNull();
    expect(parseHeartbeat({ a: '0.0.9999' }, P)).toBeNull();
    expect(parseHeartbeat(null, P)).toBeNull();
  });
});

describe('isPetitionConsent', () => {
  const A = '0.0.7000';
  test.each([
    ['tagged with petition seq', { t: 'CONSENT', agent: A, petition: 5 }, true],
    ['tagged without seq', { t: 'CONSENT', agent: A }, true],
    ['tagged, seq as string', { t: 'CONSENT', agent: A, petition: '5' }, true],
    ['tagged, wrong seq', { t: 'CONSENT', agent: A, petition: 4 }, false],
    ['tagged, approve false', { t: 'CONSENT', agent: A, approve: false }, false],
    ['decision form (Haiku Desk)', { agent: A, decision: 'PETITION', approve: true }, true],
    ['decision form with seq', { agent: A, decision: 'PETITION', approve: true, petition: 5 }, true],
    ['decision form needs approve true', { agent: A, decision: 'PETITION' }, false],
    ['decision form, other agent', { agent: '0.0.1', decision: 'PETITION', approve: true }, false],
    ['close consent never counts', { caseId: 'c1', decision: 'CLOSE', approve: true }, false],
    ['close consent naming the agent', { caseId: 'c1', agent: A, decision: 'CLOSE', approve: true }, false],
    ['chapter decision value', { agent: A, decision: '11', approve: true }, false],
    ['Haiku Desk superset shape', { t: 'CONSENT', agent: A, decision: 'PETITION', approve: true, petition: 5 }, true],
    ['tagged but decision CLOSE', { t: 'CONSENT', agent: A, decision: 'CLOSE', approve: true }, false],
  ] as const)('%s', (_n, body, want) => {
    expect(isPetitionConsent(body as Record<string, unknown>, A, 5)).toBe(want);
  });
});
