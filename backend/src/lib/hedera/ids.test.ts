import { describe, expect, test } from 'bun:test';
import { findTxId, fromChunkInfo, toMirrorTxId } from './ids.ts';

const chunk = (account_id: string, transaction_valid_start: string) => ({ initial_transaction_id: { account_id, transaction_valid_start } });

describe('tx id normalization', () => {
  test.each([
    ['0.0.5@1700000000.123456789', '0.0.5-1700000000-123456789'],
    ['0.0.5@1700000000.5', '0.0.5-1700000000-000000005'],
    ['0.0.5-1700000000-5', '0.0.5-1700000000-000000005'],
    ['0.0.5-1700000000-000000005', '0.0.5-1700000000-000000005'],
    ['0.0.5@1700000000', null],
    ['https://hashscan.io/testnet/transaction/0.0.5-1700000000-5', null],
  ])('toMirrorTxId(%s)', (s, out) => expect(toMirrorTxId(s)).toBe(out));

  test('SDK and mirror forms of one tx normalize to the same id', () => {
    expect(toMirrorTxId('0.0.5@1700000000.42')).toBe(toMirrorTxId('0.0.5-1700000000-000000042'));
  });

  test.each([
    ['paid in 0.0.5@1700000000.5 today', '0.0.5-1700000000-000000005'],
    ['https://hashscan.io/testnet/transaction/0.0.5-1700000000-42', '0.0.5-1700000000-000000042'],
    ['no id here', null],
  ])('findTxId(%s)', (s, out) => expect(findTxId(s)).toBe(out));

  test.each([
    [chunk('0.0.5', '1700000000.000000007'), '0.0.5-1700000000-000000007'],
    [chunk('0.0.5', '1700000000.7'), '0.0.5-1700000000-000000007'],
    [chunk('0.0.5', '1700000000'), '0.0.5-1700000000-000000000'],
    [chunk('0.0.5', 'garbage'), null],
    [chunk('', '1700000000.1'), null],
    [null, null],
  ])('fromChunkInfo(%o)', (c, out) => expect(fromChunkInfo(c)).toBe(out));
});
