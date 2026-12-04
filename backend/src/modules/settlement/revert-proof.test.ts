import { describe, expect, test } from 'bun:test';
import { batchRevertProof } from './revert-proof.ts';

const TRUSTEE = '0.0.10349667';
const ESTATE = '0.0.12000001';
const row = (id: string, name: string, result: string, parent: string | null, hbar: [string, number][] = []) => ({
  transaction_id: id,
  name,
  result,
  consensus_timestamp: parent ? `${id.split('-')[1]}.1` : '1796400000.000000001',
  parent_consensus_timestamp: parent,
  transfers: hbar.map(([account, amount]) => ({ account, amount, is_approval: false })),
  token_transfers: [],
});
const fee: [string, number][] = [[TRUSTEE, -90_000], ['0.0.98', 90_000]];
const OUTER_TS = '1796400000.000000001';

describe('batchRevertProof', () => {
  test('failed batch whose inners only charged fees proves nothing moved', () => {
    const p = batchRevertProof(
      [
        row(`${TRUSTEE}-1796399990-000000001`, 'ATOMICBATCH', 'INNER_TRANSACTION_FAILED', null, fee),
        row(`${TRUSTEE}-1796399990-000000002`, 'CRYPTOTRANSFER', 'REVERTED_SUCCESS', OUTER_TS, fee),
        row(`${TRUSTEE}-1796399990-000000003`, 'CRYPTOTRANSFER', 'INSUFFICIENT_ACCOUNT_BALANCE', OUTER_TS, fee),
      ],
      [ESTATE],
    );
    expect(p.ok).toBe(true);
    expect('inners' in p && p.inners.map((i) => i.result)).toEqual(['REVERTED_SUCCESS', 'INSUFFICIENT_ACCOUNT_BALANCE']);
  });

  test('an inner leg on a watched account fails the proof', () => {
    const p = batchRevertProof(
      [
        row(`${TRUSTEE}-1796399990-000000001`, 'ATOMICBATCH', 'INNER_TRANSACTION_FAILED', null, fee),
        row(`${TRUSTEE}-1796399990-000000002`, 'CRYPTOTRANSFER', 'SUCCESS', OUTER_TS, [...fee, [TRUSTEE, -1_000_000], [ESTATE, 1_000_000]]),
      ],
      [ESTATE],
    );
    expect(p).toMatchObject({ ok: false, reason: 'an inner moved value for a watched account' });
  });

  test('a successful batch or a missing outer is not a revert', () => {
    expect(batchRevertProof([row(`${TRUSTEE}-1796399990-000000001`, 'ATOMICBATCH', 'SUCCESS', null, fee)], [ESTATE])).toMatchObject({ ok: false, reason: 'batch succeeded' });
    expect(batchRevertProof([], [ESTATE])).toMatchObject({ ok: false, reason: 'outer batch not on mirror' });
  });
});
