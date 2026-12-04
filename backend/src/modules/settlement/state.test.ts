import { describe, expect, test } from 'bun:test';
import { publicCode } from './state.ts';

// POST /chapter/cases/:id/close returns publicCode(r.error) for a FAILED close.
describe('publicCode', () => {
  test('response codes pass through', () => {
    for (const s of ['SUCCESS', 'INSUFFICIENT_PAYER_BALANCE', 'INVALID_SIGNATURE']) expect(publicCode(s)).toBe(s);
  });
  test('free text and non-strings collapse to FAILED', () => {
    for (const s of ['Error: connect ECONNREFUSED 10.0.0.4:50211', 'precheck INVALID_SIGNATURE', 'http://key@rpc failed', 'OK', 'A'.repeat(65), '', null, undefined, 42]) {
      expect(publicCode(s)).toBe('FAILED');
    }
  });
});
