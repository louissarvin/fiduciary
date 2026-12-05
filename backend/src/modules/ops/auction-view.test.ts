import { describe, expect, test } from 'bun:test';
import { auctionConfigView } from './routes.ts';

describe('auctionConfigView', () => {
  test('reports a refused config without leaking long text', () => {
    const v = auctionConfigView({ ok: false, reason: 'x'.repeat(500) });
    expect(v).toEqual({ ok: false, reason: 'x'.repeat(200) });
  });
});
