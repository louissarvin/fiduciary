import { describe, expect, test } from 'bun:test';
import { decodeTopic, type TopicMessage } from './mirror.ts';

const AGENT = '0.0.7000';
const STRANGER = '0.0.7999';
const VS = '1796290100.000000007';
const TX = `${AGENT}-1796290100-000000007`;

const chunk = (seq: number, number: number, total: number, part: string, payer = AGENT, initial = AGENT): TopicMessage => ({
  consensus_timestamp: `${1796290100 + seq}.000000100`,
  message: Buffer.from(part).toString('base64'),
  payer_account_id: payer,
  sequence_number: seq,
  running_hash: '',
  chunk_info: { initial_transaction_id: { account_id: initial, transaction_valid_start: VS, nonce: 0, scheduled: false }, number, total },
});

describe('decodeTopic', () => {
  test('duplicate chunk numbers are dropped, before and after the group completes', () => {
    const { messages, incomplete } = decodeTopic([chunk(1, 1, 3, 'ab'), chunk(2, 2, 3, 'cd'), chunk(3, 2, 3, 'XX'), chunk(4, 3, 3, 'ef'), chunk(5, 3, 3, 'YY')]);
    expect(messages.map((m) => m.text)).toEqual(['abcdef']);
    expect(incomplete).toBe(0);
  });

  test('out-of-order chunks: bytes by chunk number, seq and firstChunkTs from chunk 1, ts from the last chunk to land', () => {
    const { messages } = decodeTopic([chunk(9, 1, 3, 'ab'), chunk(7, 3, 3, 'ef'), chunk(8, 2, 3, 'cd')]);
    expect(messages).toEqual([{ hcsSeq: 9, ts: '1796290109.000000100', firstChunkTs: '1796290109.000000100', payer: AGENT, txId: TX, text: 'abcdef' }]);
  });

  test('in-order chunks keep the last chunk ts apart from the first', () => {
    const [m] = decodeTopic([chunk(1, 1, 2, 'ab'), chunk(2, 2, 2, 'cd')]).messages;
    expect(m).toMatchObject({ hcsSeq: 1, ts: '1796290102.000000100', firstChunkTs: '1796290101.000000100' });
  });

  test('a chunk paid by someone other than the initial payer cannot complete or poison a group', () => {
    const forged = chunk(2, 2, 2, '"evil"}', STRANGER, AGENT);
    expect(decodeTopic([chunk(1, 1, 2, '{"a":'), forged])).toMatchObject({ messages: [], incomplete: 1 });
    expect(decodeTopic([chunk(1, 1, 2, '{"a":'), forged, chunk(3, 2, 2, '1}')]).messages.map((m) => m.text)).toEqual(['{"a":1}']);
  });

  test('chunk numbers out of range and disagreeing totals are dropped', () => {
    const { messages, incomplete } = decodeTopic([chunk(1, 1, 2, 'ab'), chunk(2, 3, 2, 'zz'), chunk(3, 2, 3, 'yy'), chunk(4, 0, 2, 'xx')]);
    expect(messages).toEqual([]);
    expect(incomplete).toBe(1);
  });

  test('single-chunk and chunkless messages pass through in seq order', () => {
    const plain: TopicMessage = { ...chunk(2, 1, 1, 'two'), chunk_info: null };
    const { messages } = decodeTopic([plain, chunk(1, 1, 1, 'one')]);
    expect(messages.map((m) => [m.hcsSeq, m.text, m.txId])).toEqual([[1, 'one', TX], [2, 'two', null]]);
  });

  test('messages come out in completion order; incomplete chunks come back as pending', () => {
    const single = { ...chunk(2, 1, 1, 'mid'), chunk_info: null };
    const { messages, pending } = decodeTopic([chunk(1, 1, 2, 'ab'), single, chunk(3, 2, 2, 'cd'), chunk(4, 1, 2, 'zz', AGENT, AGENT)]);
    expect(messages.map((m) => m.text)).toEqual(['mid', 'abcd']);
    expect(pending.map((m) => m.sequence_number)).toEqual([]);
    const split = decodeTopic([chunk(1, 1, 2, 'ab'), single]);
    expect(split.pending.map((m) => m.sequence_number)).toEqual([1]);
    expect(decodeTopic([...split.pending, chunk(3, 2, 2, 'cd')]).messages.map((m) => m.text)).toEqual(['abcd']);
  });
});
