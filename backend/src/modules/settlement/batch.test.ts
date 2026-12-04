import { afterAll, describe, expect, test } from 'bun:test';
import { Client, PrivateKey } from '@hiero-ledger/sdk';
import { encodeFunctionData, parseAbi } from 'viem';
import { MAX_LINES_PER_INNER, buildCloseBatch, estimateBatchBytes, planInners, type PayoutLine } from './batch.ts';

// Offline: frozen and signed with a throwaway key, never submitted.
const key = PrivateKey.generateECDSA();
const client = Client.forTestnet({ scheduleNetworkUpdate: false }).setOperator('0.0.10349667', key);
afterAll(() => client.close());

const CASE = 'cmiq1x2y3z4a5b6c7d8e9f0g1';
const nftCalldata = encodeFunctionData({
  abi: parseAbi(['function transferFrom(address from, address to, uint256 tokenId)']),
  functionName: 'transferFrom',
  args: ['0x195bb591b771d4bfbeb3167d2e358b5a5ef039bf', '0x6131af4982aa6e089dc30b93a9f932f3e4a9fdfc', 1234n]
});
const lines = (n: number, both = true): PayoutLine[] =>
  Array.from({ length: n }, (_, i) => ({
    account: `0.0.${10_349_700 + i}`,
    usdcMicro: 1_234_567n + BigInt(i),
    tinybar: both ? 98_765_432_100n : 0n
  }));

const build = async (ls: PayoutLine[], topup: bigint, nft: boolean) => {
  const specs = planInners({ caseId: CASE, tag: 'a1b2c3d4', lines: ls, topupTinybar: topup, nftCalldata: nft ? nftCalldata : undefined });
  const built = await buildCloseBatch({
    client,
    batchKey: key,
    trustee: '0.0.10349667',
    estate: '0.0.12000001',
    usdcTokenId: '0.0.429274',
    identityContract: '0.0.7919997',
    lines: ls,
    specs
  });
  return { specs, built, estimate: estimateBatchBytes(specs, ls) };
};

describe('batch size estimator', () => {
  const shapes: [number, boolean, bigint, boolean][] = [
    [1, false, 0n, false],
    [1, true, 0n, true],
    [3, true, 5_000_000_000n, true],
    [8, true, 0n, true],
    [14, false, 1n, true],
    [16, true, 1n, true]
  ];
  for (const [n, both, topup, nft] of shapes) {
    test(`${n} lines, both=${both}, topup=${topup > 0n}, nft=${nft}: upper bound within 25%`, async () => {
      const { built, estimate } = await build(lines(n, both), topup, nft);
      expect(estimate).toBeGreaterThanOrEqual(built.bytes);
      expect(estimate).toBeLessThanOrEqual(Math.ceil(built.bytes * 1.25));
    });
  }

  test('grouped payouts when one inner per line is too big', async () => {
    const ls = lines(40);
    const { specs, built, estimate } = await build(ls, 1n, true);
    const pays = specs.filter((s) => s.kind === 'PAYOUT');
    expect(pays.length).toBe(Math.ceil(40 / MAX_LINES_PER_INNER));
    expect(estimate).toBeGreaterThanOrEqual(built.bytes);
    expect(built.bytes).toBeLessThanOrEqual(6_144);
  });
});

describe('batch layout', () => {
  test('top-up first, NFT last, zero lines dropped, ids stamped', async () => {
    const ls = [...lines(3), { account: '0.0.9', usdcMicro: 0n, tinybar: 0n }];
    const { specs, built } = await build(ls, 7n, true);
    expect(specs.map((s) => s.kind)).toEqual(['TOPUP', 'PAYOUT', 'PAYOUT', 'PAYOUT', 'NFT']);
    expect(built.innerIds.length).toBe(5);
    expect(new Set(built.innerIds).size).toBe(5);
    expect(specs.every((s) => new TextEncoder().encode(s.memo).length <= 100)).toBe(true);
  });

  test('too many lines for one batch throws', () => {
    expect(() => planInners({ caseId: CASE, tag: 'x', lines: lines(600), topupTinybar: 0n })).toThrow('does not fit');
  });
});
