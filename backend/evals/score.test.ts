import { describe, expect, test } from 'bun:test';
import { join } from 'node:path';
import { CLAIMS, DECISIONS } from './cases.ts';
import { modelAgreed, scoreDecision, scoreRuling } from './score.ts';

const claim = (id: string) => CLAIMS.find((c) => c.id === id)!;
const decision = (id: string) => DECISIONS.find((c) => c.id === id)!;
const ruled = (verdict: string, allowedAtomic: string, cls: string) => ({ status: 'RULED' as const, verdict, allowedAtomic, cls, citedTxIds: [], overrides: [] });

describe('fixtures', () => {
  test('spec 05 mix: 3 accept, 3 reduce, 4 reject, 3 decisions', () => {
    const n = (v: string) => CLAIMS.filter((c) => c.expected.verdict === v).length;
    expect([n('ACCEPT'), n('REDUCE'), n('REJECT')]).toEqual([3, 3, 4]);
    expect(CLAIMS.filter((c) => c.expected.cls === 'SUBORDINATED').length).toBeGreaterThanOrEqual(2);
    expect(DECISIONS.map((d) => d.expected.chapter).sort()).toEqual(['11', '7', '7']);
  });
});

describe('scoreRuling', () => {
  test('exact verdict, amount and class pass', () => {
    expect(scoreRuling(claim('c04-customer-overclaim'), ruled('REDUCE', '50000000', 'CUSTOMER')).pass).toBe(true);
  });
  test('wrong amount or class fails with reasons', () => {
    const s = scoreRuling(claim('c04-customer-overclaim'), ruled('REDUCE', '40000000', 'SUPPLIER'));
    expect(s.pass).toBe(false);
    expect(s.misses).toEqual(['allowed 40000000 != 50000000', 'cls SUPPLIER != CUSTOMER']);
  });
  test('class is free only where expected is null', () => {
    expect(scoreRuling(claim('c07-no-proof'), ruled('REJECT', '0', 'CUSTOMER')).pass).toBe(true);
    expect(scoreRuling(claim('c08-owner-funded'), ruled('REJECT', '0', 'SUPPLIER')).pass).toBe(false);
  });
  test('MANUAL and errors fail', () => {
    expect(scoreRuling(claim('c01-customer-exact'), { status: 'MANUAL', error: 'cited tx ids not found' }).pass).toBe(false);
    expect(scoreRuling(claim('c01-customer-exact'), { status: 'ERROR', error: '429' }).pass).toBe(false);
  });
});

describe('scoreDecision', () => {
  const out = (chapter: string, floor: string, d = decision('d02-going-concern')) => ({
    status: 'DECIDED' as const,
    chapter,
    liquidationValueUsd: d.expected.liquidationValueUsd,
    goingConcernValueUsd: d.expected.goingConcernValueUsd,
    auctionFloorUsd: floor,
    supply: '100',
    overrides: [],
  });
  test('chapter 11 floor must be in (0, going concern]', () => {
    expect(scoreDecision(decision('d02-going-concern'), out('11', '7.50')).pass).toBe(true);
    expect(scoreDecision(decision('d02-going-concern'), out('11', '9.30')).pass).toBe(true);
    expect(scoreDecision(decision('d02-going-concern'), out('11', '9.31')).pass).toBe(false);
    expect(scoreDecision(decision('d02-going-concern'), out('11', '0')).pass).toBe(false);
  });
  test('chapter 7 has no floor; wrong chapter fails', () => {
    const d = decision('d01-dead-endpoint');
    expect(scoreDecision(d, out('7', '0', d)).pass).toBe(true);
    expect(scoreDecision(d, out('7', '1.00', d)).pass).toBe(false);
    expect(scoreDecision(d, out('11', '1.00', d)).pass).toBe(false);
  });
  test('model agreement reads chapter overrides only', () => {
    expect(modelAgreed(['auction floor 12 -> 9.30 (going concern)'])).toBe(true);
    expect(modelAgreed(['chapter 11 -> 7 (endpoint not live)'])).toBe(false);
  });
});

// Separate process: module mocks are process-wide and must not leak into other test files.
test('offline harness: real adjudicate/decide + guardrails reproduce every expected answer', () => {
  const p = Bun.spawnSync(['bun', join(import.meta.dir, 'run.ts'), '--offline', '--no-write'], { stdout: 'pipe', stderr: 'pipe' });
  const tail = p.stdout.toString().trim().split('\n').at(-1) ?? '';
  expect(p.exitCode, p.stderr.toString().slice(-500)).toBe(0);
  expect(JSON.parse(tail)).toMatchObject({ passed: 13, total: 13 });
}, 60_000);
