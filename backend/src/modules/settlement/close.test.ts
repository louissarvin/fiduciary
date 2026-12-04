import { describe, expect, test } from 'bun:test';
import { planInners } from './batch.ts';
import { closeTrailEntries, submittedState } from './close.ts';
import { parseClose, type CloseState } from './state.ts';

const lines = [
  { account: '0.0.10', role: 'FEE', usdMicro: 0n, usdcMicro: 5n, tinybar: 0n },
  { account: '0.0.20', role: 'ESCROW', claimId: 'c1', usdMicro: 0n, usdcMicro: 0n, tinybar: 7n, escrowFor: '0.0.30', escrowReason: 'deleted' }
];
const prepared = {
  waterfall: { estateMicro: '12' },
  waterfallHash: 'ab'.repeat(32),
  lines,
  topupTinybar: 3n,
  price: { microUsdPerHbar: 90_000n, source: 'consent' as const },
  nft: { agentId: 42n, from: '0x00000000000000000000000000000000000000a1' as const, to: '0x00000000000000000000000000000000000000b2' as const },
  nftSkipped: null,
  surplus: { tinybar: 0n, usdcMicro: 0n }
};
const specs = planInners({ caseId: 'k1', tag: 'tag', lines, topupTinybar: 3n, nftCalldata: '0x1234' });
const built = { outerId: '0.0.5@1.2', innerIds: ['0.0.5@1.3', '0.0.5@1.4', '0.0.5@1.5'], bytes: 900 };
const building: CloseState = { phase: 'BUILDING', prevStatus: 'DECIDED', attempts: [{ outerId: null, status: 'NOT_SUBMITTED', at: 't0' }] };

describe('submittedState', () => {
  test('persists the batch ids, plan and stringified waterfall, keeping prior attempts', () => {
    const cs = submittedState(building, prepared as never, specs, built, 't1');
    expect(cs).toEqual({
      phase: 'SUBMITTED',
      prevStatus: 'DECIDED',
      attempts: building.attempts,
      outerId: built.outerId,
      innerIds: built.innerIds,
      specs: specs.map((s) => ({ kind: s.kind, lines: s.kind === 'PAYOUT' ? s.lines : undefined, memo: s.memo })),
      waterfall: prepared.waterfall,
      waterfallHash: prepared.waterfallHash,
      lines: [
        { account: '0.0.10', role: 'FEE', claimId: null, usdcMicro: '5', tinybar: '0' },
        { account: '0.0.20', role: 'ESCROW', claimId: 'c1', usdcMicro: '0', tinybar: '7', escrowFor: '0.0.30', escrowReason: 'deleted' }
      ],
      topupTinybar: '3',
      microUsdPerHbar: '90000',
      priceSource: 'consent',
      nft: { agentId: '42', from: prepared.nft.from, to: prepared.nft.to },
      nftSkipped: null,
      bytes: 900,
      submittedAt: 't1'
    });
    expect(parseClose(JSON.parse(JSON.stringify(cs)))?.phase).toBe('SUBMITTED');
  });

  test('records surplus only when the estate holds some', () => {
    const cs = submittedState(building, { ...prepared, surplus: { tinybar: 1n, usdcMicro: 0n } } as never, specs, built, 't1');
    expect(cs).toMatchObject({ surplusTinybar: '1', surplusUsdcMicro: '0' });
    expect(submittedState(building, prepared as never, specs, built, 't1')).not.toHaveProperty('surplusTinybar');
  });
});

describe('closeTrailEntries', () => {
  const outcome = { outerId: built.outerId, status: 'SUCCESS', inners: built.innerIds.map((txId) => ({ txId, status: 'SUCCESS' })) };

  test('one BATCH_CLOSE without an identity transfer', () => {
    const cs = submittedState(building, { ...prepared, nft: null } as never, specs, built, 't1');
    expect(closeTrailEntries('k1', cs, outcome)).toEqual([
      { actor: 'TRUSTEE', action: 'BATCH_CLOSE', ref: 'k1', txIds: [built.outerId, ...built.innerIds], chain: 'hedera' }
    ]);
  });

  test('IDENTITY_TRANSFER carries the NFT inner tx id', () => {
    const cs = submittedState(building, prepared as never, specs, built, 't1');
    const nftAt = specs.findIndex((s) => s.kind === 'NFT');
    expect(closeTrailEntries('k1', cs, outcome)[1]).toEqual({ actor: 'TRUSTEE', action: 'IDENTITY_TRANSFER', ref: 'k1', txIds: [built.innerIds[nftAt]], chain: 'hedera' });
  });
});
