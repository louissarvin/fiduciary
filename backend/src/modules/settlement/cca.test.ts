import { describe, expect, test } from 'bun:test';
import type { Address } from 'viem';
import { BidBelowClearing, checkHook, clearingRace, orderedFills, pendingClaims, TxRevert } from './cca.ts';

const A: Address = '0x00000000000000000000000000000000000000aA';
const B: Address = '0x00000000000000000000000000000000000000bb';
const fill = (id: string, owner: Address, tokensFilled = '1') => ({ id, owner, tokensFilled });

describe('settle fills', () => {
  test('ordered by numeric bid id, deduped with the last write kept', () => {
    const out = orderedFills([fill('10', A), fill('2', B), fill('10', B, '7'), fill('9', A)]);
    expect(out.map((f) => f.id)).toEqual(['2', '9', '10']);
    expect(out[2]).toEqual(fill('10', B, '7'));
  });

  test('pending claims group unclaimed ids per owner case-insensitively, in bid order', () => {
    const lower = A.toLowerCase() as Address;
    const ordered = orderedFills([fill('1', A), fill('2', B), fill('3', lower), fill('4', A)]);
    const pending = pendingClaims(ordered, { '4': '0x' });
    expect([...pending.values()]).toEqual([
      { owner: A, ids: [1n, 3n] },
      { owner: B, ids: [2n] }
    ]);
  });

  test('nothing pending once every fill has a claim record', () => {
    expect(pendingClaims([fill('1', A)], { '1': '0xabc' }).size).toBe(0);
  });
});

describe('checkHook source', () => {
  // Both refusals happen before any chain read, so no client is needed.
  const noChain = null as never;

  test('an injected source without a hook is refused', async () => {
    await expect(checkHook(noChain, {})).rejects.toThrow('CCA_VALIDATION_HOOK is required');
  });

  test('a hook without a minimum is refused', async () => {
    await expect(checkHook(noChain, { CCA_VALIDATION_HOOK: B })).rejects.toThrow('CCA_MIN_BID_MICRO is required');
  });
});

describe('placeBid clearing race', () => {
  const race = new TxRevert('submitBid', 'BidMustBeAboveClearingPrice');

  test('a BidMustBeAboveClearingPrice revert becomes BidBelowClearing with the re-read price', async () => {
    const e = await clearingRace(race, 100n, 7n, async () => 140n);
    expect(e).toBeInstanceOf(BidBelowClearing);
    expect(e).toBeInstanceOf(TxRevert);
    expect(e).toMatchObject({ functionName: 'submitBid', errorName: 'BidMustBeAboveClearingPrice', maxPriceQ96: 100n, clearingPriceQ96: 140n, tick: 7n });
    expect((e as Error).message).toContain('clearing 140');
  });

  test('other reverts and errors pass through without a re-read', async () => {
    let reads = 0;
    const read = async () => {
      reads++;
      return 1n;
    };
    const other = new TxRevert('submitBid', 'ValidationHookCallFailed');
    const plain = new Error('rpc down');
    expect(await clearingRace(other, 1n, 1n, read)).toBe(other);
    expect(await clearingRace(plain, 1n, 1n, read)).toBe(plain);
    expect(reads).toBe(0);
  });

  test('a failed re-read keeps the original revert', async () => {
    expect(await clearingRace(race, 1n, 1n, () => Promise.reject(new Error('lens')))).toBe(race);
  });
});
