import { describe, expect, test } from 'bun:test';
import { AuditTrail, auditTrail, trailMessage, type TrailEvent, type TrailMessage } from './auditTrail.ts';
import { HCS_MAX_BYTES } from './hcs.ts';

const ev = (ref = 'case-1', txIds: TrailEvent['txIds'] = ['0.0.10349667@1796320066.946397366']): TrailEvent => ({ actor: 'TRUSTEE', action: 'DOCKET_ENTRY', ref, txIds, chain: 'hedera' });
const quietLog = () => {
  const lines: string[] = [];
  return { lines, log: { warn: (_o: object, m: string) => void lines.push(m), error: (_o: object, m: string) => void lines.push(m) } };
};
const fast = { maxQueue: 500, maxTries: 3, baseDelayMs: 1 };
const bytes = (m: TrailMessage) => new TextEncoder().encode(JSON.stringify(m)).length;

describe('trailMessage', () => {
  test('carries the spec fields, normalizes SDK ids, drops skipped steps', () => {
    const m = trailMessage(ev('case-1', ['0.0.10349667@1796320066.5', '0x', null, undefined, '0xabc']), new Date('2026-12-05T00:00:00Z'));
    expect(m).toEqual({ v: 1, schema: 'fiduciary.audit-trail/1', ts: '2026-12-05T00:00:00.000Z', actor: 'TRUSTEE', action: 'DOCKET_ENTRY', ref: 'case-1', txIds: ['0.0.10349667-1796320066-000000005', '0xabc'], chain: 'hedera' });
  });

  test('stays in one HCS chunk and counts what it dropped', () => {
    const hashes = Array.from({ length: 40 }, (_, i) => `0x${i.toString(16).padStart(64, 'f')}`);
    const m = trailMessage({ ...ev('x'.repeat(500), hashes), action: 'CCA_SETTLE', chain: 'sepolia' });
    expect(bytes(m)).toBeLessThanOrEqual(HCS_MAX_BYTES);
    expect(m.ref.length).toBe(100);
    expect(m.txIds.length + m.more!).toBe(40);
  });
});

describe('AuditTrail queue', () => {
  test('record returns immediately while the publish is pending, then sends in order', async () => {
    const sent: string[] = [];
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const t = new AuditTrail(async (m) => {
      await gate;
      sent.push(m.ref);
    }, quietLog().log, fast);
    expect(t.record(ev('a'))).toBeUndefined();
    t.record(ev('b'));
    expect(sent).toEqual([]);
    release();
    await t.flush(1_000);
    expect(sent).toEqual(['a', 'b']);
    expect(t.sent).toBe(2);
  });

  test('retries a failing publish, then succeeds', async () => {
    let calls = 0;
    const t = new AuditTrail(async () => {
      if (++calls < 3) throw new Error('BUSY');
    }, quietLog().log, fast);
    t.record(ev());
    await t.flush(1_000);
    expect(calls).toBe(3);
    expect(t.sent).toBe(1);
    expect(t.dropped).toBe(0);
  });

  test('gives up after maxTries, logs, and keeps draining', async () => {
    const q = quietLog();
    const sent: string[] = [];
    const t = new AuditTrail(async (m) => {
      if (m.ref === 'bad') throw new Error('INVALID_TOPIC_SUBMIT_KEY');
      sent.push(m.ref);
    }, q.log, fast);
    t.record(ev('bad'));
    t.record(ev('good'));
    await t.flush(1_000);
    expect(sent).toEqual(['good']);
    expect(t.dropped).toBe(1);
    expect(q.lines).toContain('audit trail publish gave up');
  });

  test('a synchronous throw in send never reaches the caller', async () => {
    const t = new AuditTrail((() => {
      throw new Error('boom');
    }) as never, quietLog().log, fast);
    expect(() => t.record(ev())).not.toThrow();
    await t.flush(1_000);
    expect(t.dropped).toBe(1);
  });

  test('bounded: overflow drops the oldest waiting entry, never the one in flight', async () => {
    const q = quietLog();
    const sent: string[] = [];
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const t = new AuditTrail(async (m) => {
      await gate;
      sent.push(m.ref);
    }, q.log, { ...fast, maxQueue: 2 });
    for (const r of ['inflight', 'w1', 'w2', 'w3']) t.record(ev(r));
    expect(t.pending).toBe(2);
    release();
    await t.flush(1_000);
    expect(sent).toEqual(['inflight', 'w2', 'w3']);
    expect(t.dropped).toBe(1);
    expect(q.lines).toContain('audit trail queue full, dropped oldest');
  });

  test('an entry recorded as the drain finishes is still sent', async () => {
    const sent: string[] = [];
    const t = new AuditTrail(async (m) => void sent.push(m.ref), quietLog().log, fast);
    t.record(ev('a'));
    await t.flush(1_000);
    t.record(ev('b'));
    await t.flush(1_000);
    expect(sent).toEqual(['a', 'b']);
  });

  test('without a sender it is a no-op; the live instance is off under bun test', async () => {
    const t = new AuditTrail(null);
    t.record(ev());
    expect(t.pending).toBe(0);
    auditTrail.record(ev());
    expect(auditTrail.pending).toBe(0);
    expect(auditTrail.sent).toBe(0);
  });
});
