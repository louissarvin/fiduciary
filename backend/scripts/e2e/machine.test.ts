import { describe, expect, test } from 'bun:test';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { dryRun, loadCheckpoint, newCheckpoint, runStages, saveCheckpoint, selectStages, STAGES, type Stage, type StageName } from './machine.ts';

const AT = '2026-12-04T20:00:00.000Z';

function fakeStages(behave: Partial<Record<StageName, (n: number) => Promise<{ status: 'done' | 'skipped'; data?: Record<string, unknown> }>>> = {}) {
  const calls: StageName[] = [];
  const inspected: StageName[] = [];
  const stages: Stage<object>[] = STAGES.map((name) => ({
    name,
    timeoutMs: 1_000,
    plan: `plan ${name}`,
    inspect: async () => {
      inspected.push(name);
      return `state ${name}`;
    },
    run: async () => {
      calls.push(name);
      return (behave[name] ?? (async () => ({ status: 'done' as const })))(calls.filter((c) => c === name).length);
    },
  }));
  return { stages, calls, inspected };
}

const harness = (sel: { from?: string; only?: string } = {}, behave?: Parameters<typeof fakeStages>[0], cp = newCheckpoint('desk3', AT)) => {
  const f = fakeStages(behave);
  const saves: string[] = [];
  const logs: string[] = [];
  const opts = { stages: f.stages, selection: sel, cp, save: () => saves.push(JSON.stringify(cp)), ctx: {}, log: (m: string) => logs.push(m), now: () => AT };
  return { ...f, cp, saves, logs, opts };
};

describe('selectStages', () => {
  test('all stages in order by default', () => expect(selectStages({})).toEqual([...STAGES]));
  test('--from starts at the stage', () => expect(selectStages({ from: 'bids' })).toEqual(['bids', 'waitAuctionSettled', 'closeConsent', 'waitClosed', 'teardown']));
  test('--only runs one stage', () => expect(selectStages({ only: 'audit' })).toEqual(['audit']));
  test('rejects unknown stages and both flags', () => {
    expect(() => selectStages({ from: 'nope' })).toThrow('unknown stage');
    expect(() => selectStages({ from: 'audit', only: 'bids' })).toThrow('not both');
  });
});

describe('runStages', () => {
  test('runs every stage once and checkpoints each', async () => {
    const h = harness();
    const r = await runStages(h.opts);
    expect(r.ok).toBe(true);
    expect(h.calls).toEqual([...STAGES]);
    expect(h.saves.length).toBe(STAGES.length);
    expect(Object.values(h.cp.stages).every((s) => s.status === 'done')).toBe(true);
  });

  test('skips stages already done or skipped on resume', async () => {
    const cp = newCheckpoint('desk3', AT);
    cp.stages.fundBuyers = { status: 'done', at: AT };
    cp.stages.fundUsdc = { status: 'done', at: AT };
    cp.stages.completeBuyers = { status: 'skipped', at: AT };
    const h = harness({}, {}, cp);
    await runStages(h.opts);
    expect(h.calls).not.toContain('fundBuyers');
    expect(h.calls).not.toContain('completeBuyers');
    expect(h.calls[0]).toBe('demand');
  });

  test('reruns the stage named by --only or --from even if done', async () => {
    const cp = newCheckpoint('desk3', AT);
    cp.stages.audit = { status: 'done', at: AT };
    cp.stages.spendDown = { status: 'done', at: AT };
    const only = harness({ only: 'audit' }, {}, cp);
    await runStages(only.opts);
    expect(only.calls).toEqual(['audit']);
    const from = harness({ from: 'audit' }, {}, cp);
    await runStages(from.opts);
    expect(from.calls[0]).toBe('audit');
    expect(from.calls).not.toContain('spendDown');
  });

  test('stops at the first failure, records it, and resumes there', async () => {
    const h = harness({}, { tunnel: async (n) => (n === 1 ? Promise.reject(new Error('dns not ready')) : { status: 'done' }) });
    const r = await runStages(h.opts);
    expect(r).toMatchObject({ ok: false, failed: 'tunnel' });
    expect(h.cp.stages.tunnel).toMatchObject({ status: 'failed', error: 'dns not ready' });
    expect(h.calls).not.toContain('audit');
    const again = await runStages(h.opts);
    expect(again.ok).toBe(true);
    expect(h.calls.filter((c) => c === 'fundBuyers').length).toBe(1);
    expect(h.calls.filter((c) => c === 'tunnel').length).toBe(2);
  });

  test('keeps earlier data when a rerun fails', async () => {
    const cp = newCheckpoint('desk3', AT);
    cp.stages.bids = { status: 'failed', at: AT, data: { bids: { A: 1 } } };
    const h = harness({ only: 'bids' }, { bids: async () => Promise.reject(new Error('rpc')) }, cp);
    await runStages(h.opts);
    expect(h.cp.stages.bids?.data).toEqual({ bids: { A: 1 } });
  });

  test('a stage that outlives its timeout fails and sees its signal abort', async () => {
    let aborted = false;
    const f = fakeStages();
    const slow = f.stages.find((s) => s.name === 'waitCase')!;
    slow.timeoutMs = 20;
    slow.run = (ctx) =>
      new Promise((_r, reject) => {
        ctx.signal.addEventListener('abort', () => {
          aborted = true;
          reject(ctx.signal.reason);
        });
      });
    const cp = newCheckpoint('desk3', AT);
    const r = await runStages({ stages: f.stages, selection: { only: 'waitCase' }, cp, save: () => undefined, ctx: {}, log: () => undefined, now: () => AT });
    expect(r.ok).toBe(false);
    expect(aborted).toBe(true);
    expect(cp.stages.waitCase?.error).toContain('timed out');
  });

  test('records skipped outcomes and stage data', async () => {
    const h = harness({ only: 'bids' }, { bids: async () => ({ status: 'skipped', data: { why: 'chapter 7' } }) });
    await runStages(h.opts);
    expect(h.cp.stages.bids).toEqual({ status: 'skipped', at: AT, data: { why: 'chapter 7' } });
  });
});

describe('dryRun', () => {
  test('inspects without running or saving', async () => {
    const h = harness({ from: 'waitDecision' });
    await dryRun(h.opts);
    expect(h.calls).toEqual([]);
    expect(h.inspected).toEqual(['waitDecision', 'bids', 'waitAuctionSettled', 'closeConsent', 'waitClosed', 'teardown']);
    expect(h.logs.join('\n')).toContain('plan:  plan bids');
  });

  test('an inspect error is printed, not thrown', async () => {
    const h = harness({ only: 'audit' });
    h.stages.find((s) => s.name === 'audit')!.inspect = async () => Promise.reject(new Error('backend down'));
    await dryRun(h.opts);
    expect(h.logs.join('\n')).toContain('cannot inspect: backend down');
  });
});

describe('checkpoint file', () => {
  const dir = mkdtempSync(join(tmpdir(), 'e2e-cp-'));
  test('round-trips and serializes bigint', () => {
    const path = join(dir, 'e2e-desk3.json');
    const cp = newCheckpoint('desk3', AT);
    cp.data.caseId = 'k1';
    cp.data.gc = 5n as unknown;
    saveCheckpoint(path, cp, '2026-12-04T21:00:00.000Z');
    const back = loadCheckpoint(path, 'desk3', AT);
    expect(back.data).toEqual({ caseId: 'k1', gc: '5' });
    expect(back.updatedAt).toBe('2026-12-04T21:00:00.000Z');
  });
  test('a missing file starts fresh', () => expect(loadCheckpoint(join(dir, 'none.json'), 'desk3', AT).stages).toEqual({}));
  test('refuses a checkpoint from another desk', () => {
    const path = join(dir, 'other.json');
    writeFileSync(path, JSON.stringify(newCheckpoint('desk2', AT)));
    expect(() => loadCheckpoint(path, 'desk3', AT)).toThrow('desk2');
    expect(JSON.parse(readFileSync(path, 'utf8')).desk).toBe('desk2');
  });
});
