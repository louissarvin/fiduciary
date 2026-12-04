import { describe, expect, test } from 'bun:test';
import { newestCapped, publicCase, publicEnrollment } from './view.ts';

const row = {
  id: 'k1', enrollmentId: 'e1', account: '0.0.1', agentId: '209', trigger: 'VOLUNTARY', triggerDetail: null, status: 'DECIDED', estateAccount: '0.0.2',
  turnover: { estateTxId: 't', pull: { txId: 'p', tinybar: '1', usdcAtomic: '0', status: 'FAILED', error: 'INSUFFICIENT_PAYER_BALANCE at node 0.0.3' } },
  claimsCloseAt: null, chapter: '7',
  decision: { chapter: '7', liquidationValueUsd: '1', goingConcernValueUsd: '0', auctionFloorUsd: '0', supply: '100', rationale: ['r'], overrides: [], model: 'm', decidedAt: 'd', reasoning: 'secret chain of thought', inputs: { estate: {} } },
  auction: { phase: 'LIVE', error: 'rpc https://key@host failed' }, successorEvm: null, consentTs: null, closeTxId: null, closeResult: null,
  lastError: 'RULED: groq 500 at /v1/chat', createdAt: new Date(0), updatedAt: new Date(0),
  claims: [{ id: 'c1', caseId: 'k1', claimant: '0.0.5', source: 'FILED', cls: 'SUPPLIER', amountAtomic: '1', asset: 'HBAR', evidence: {}, note: null, feeTxId: null, status: 'RULED', ruling: 'REJECT', allowedAtomic: '0', reasons: [], citedTxIds: [], relatedness: 0, docketSeq: 1, model: 'm', reasoning: 'private', attempts: 2, createdAt: new Date(0) }],
  events: [], payouts: [],
};

describe('publicCase', () => {
  const v = publicCase(row as never) as Record<string, unknown>;
  const text = JSON.stringify(v);
  test('drops internal errors and model reasoning', () => {
    expect(v.lastError).toBeUndefined();
    expect(v.stalled).toBe(true);
    for (const s of ['groq 500', 'secret chain', 'private', 'key@host', 'INSUFFICIENT_PAYER_BALANCE', '"inputs"', '"attempts"']) expect(text).not.toContain(s);
  });
  test('keeps the public decision', () => {
    expect(v.decision).toEqual({ chapter: '7', liquidationValueUsd: '1', goingConcernValueUsd: '0', auctionFloorUsd: '0', supply: '100', rationale: ['r'], overrides: [], model: 'm', decidedAt: 'd' });
    expect((v.claims as { ruling: string }[])[0]!.ruling).toBe('REJECT');
  });
  test('a healthy case is not stalled', () => {
    expect((publicCase({ ...row, lastError: null, decision: null, auction: null, turnover: null } as never) as { stalled: boolean }).stalled).toBe(false);
  });
});

describe('publicCase closeResult', () => {
  const failed = {
    phase: 'FAILED', prevStatus: 'DECIDED', outerId: '0.0.9@1.2', specs: [{ kind: 'PAYOUT', memo: 'm' }], innerIds: ['x'], bytes: 900, waterfallHash: 'h',
    status: 'Error: connect ECONNREFUSED 10.0.0.4:50211 key=abc',
    attempts: [{ outerId: null, status: 'grpc deadline at https://key@node', at: 't1' }, { outerId: '0.0.9@1.2', status: 'INSUFFICIENT_PAYER_BALANCE', at: 't2' }],
  };
  const v = publicCase({ ...row, closeResult: failed } as never) as { closeResult: Record<string, unknown> };
  const text = JSON.stringify(v.closeResult);

  test('raw error text never reaches the public view', () => {
    for (const s of ['ECONNREFUSED', 'key=abc', 'key@node', 'grpc']) expect(text).not.toContain(s);
    expect(v.closeResult.status).toBe('FAILED');
    expect(v.closeResult.attempts).toEqual([{ outerId: null, status: 'FAILED', at: 't1' }, { outerId: '0.0.9@1.2', status: 'INSUFFICIENT_PAYER_BALANCE', at: 't2' }]);
  });
  test('only allowlisted fields are public', () => {
    expect(Object.keys(v.closeResult).sort()).toEqual(['attempts', 'outerId', 'phase', 'status', 'waterfallHash']);
  });
  test('a response code status passes through', () => {
    const ok = publicCase({ ...row, closeResult: { phase: 'DONE', status: 'SUCCESS', attempts: [] } } as never) as { closeResult: Record<string, unknown> };
    expect(ok.closeResult).toEqual({ phase: 'DONE', status: 'SUCCESS', attempts: [] });
    expect((publicCase(row as never) as { closeResult: unknown }).closeResult).toBeNull();
  });
});

describe('newestCapped', () => {
  test('keeps the newest rows, oldest first, and flags truncation', () => {
    const desc = [5, 4, 3, 2, 1];
    expect(newestCapped(desc, 3)).toEqual({ rows: [3, 4, 5], truncated: true });
    expect(newestCapped(desc.slice(0, 3), 3)).toEqual({ rows: [3, 4, 5], truncated: false });
    expect(newestCapped([], 3)).toEqual({ rows: [], truncated: false });
  });
});

describe('publicEnrollment', () => {
  const base = { id: 'e1', account: '0.0.1', agentId: '209', status: 'NOTICE', noticeAt: new Date(1_000_000) };
  test('NOTICE shows noticeAt and graceEndsAt', () => {
    const v = publicEnrollment(base as never, 86_400);
    expect(v.noticeAt).toEqual(new Date(1_000_000));
    expect(v.graceEndsAt).toEqual(new Date(1_000_000 + 86_400_000));
  });
  test('no grace outside NOTICE', () => {
    expect(publicEnrollment({ ...base, status: 'ACTIVE', noticeAt: null } as never, 86_400).graceEndsAt).toBeNull();
    expect(publicEnrollment({ ...base, status: 'IN_CASE' } as never, 86_400).graceEndsAt).toBeNull();
  });
});
