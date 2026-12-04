import { describe, expect, test } from 'bun:test';
import { ERC8004_IDENTITY } from '../../config/main-config.ts';
import { HCS_MAX_BYTES } from '../../lib/hedera/hcs.ts';
import { closeDocketPayload } from './close.ts';
import type { CloseState } from './state.ts';
import { successorCall, successorNote } from './successor.ts';

const CASE = 'cmx8ns5m00003rpw8icmtow7j';
const SUCCESSOR = '0x6131af4982aa6e089dc30b93a9f932f3e4a9fdfc';
const line = (i: number) => ({ account: `0.0.${11_716_700 + i}`, role: 'CUSTOMER', claimId: `cmx8claim${String(i).padStart(16, '0')}`, usdcMicro: '1234567', tinybar: '98765432100' });
const state = (n: number, nft: boolean): CloseState => ({
  phase: 'FINALIZING',
  prevStatus: 'AUCTION',
  outerId: '0.0.10349667@1796384821.044145311',
  waterfallHash: 'a'.repeat(64),
  waterfall: { estateMicro: '123456789', feeMicro: '6172839', hbarDustTinybar: '3' },
  lines: Array.from({ length: n }, (_, i) => line(i)),
  topupTinybar: '4000000000',
  microUsdPerHbar: '251234',
  priceSource: 'chainlink',
  nft: nft ? { agentId: '242', from: '0x195bb591b771d4bfbeb3167d2e358b5a5ef039bf', to: SUCCESSOR } : null,
  nftSkipped: null,
  attempts: [],
});
const hcsBytes = (payload: Record<string, unknown>) =>
  new TextEncoder().encode(JSON.stringify({ v: 1, schema: 'fiduciary.docket/1', caseId: CASE, type: 'CLOSE', ...payload, ts: '2026-12-04T11:46:50.226Z' })).length;

describe('successor setAgentWallet note', () => {
  test('names the registry, the function and the successor as caller and wallet', () => {
    expect(successorCall('242', SUCCESSOR)).toEqual({
      mustCall: 'setAgentWallet(uint256,address,uint256,bytes)',
      contract: ERC8004_IDENTITY,
      from: SUCCESSOR,
      args: ['242', SUCCESSOR, 'deadline<=now+300s', 'sig:AgentWalletSet by newWallet'],
    });
    const n = successorNote('242', SUCCESSOR);
    expect(n.eip712.domain).toEqual({ name: 'ERC8004IdentityRegistry', version: '1', chainId: 296, verifyingContract: ERC8004_IDENTITY });
    expect(n.eip712.message).toMatchObject({ agentId: '242', newWallet: SUCCESSOR, owner: SUCCESSOR });
  });

  test('CLOSE docket carries the successor call when the identity moved, null otherwise', () => {
    expect(closeDocketPayload(CASE, state(3, true)).successor).toEqual(successorCall('242', SUCCESSOR));
    expect(closeDocketPayload(CASE, state(3, false)).successor).toBeNull();
  });

  test('existing CLOSE fields are unchanged', () => {
    const p = closeDocketPayload(CASE, state(2, true));
    expect(p).toMatchObject({ batchTxId: '0.0.10349667-1796384821-044145311', waterfallHash: 'a'.repeat(64), estateMicro: '123456789', identity: { agentId: '242', to: SUCCESSOR }, identitySkipped: null });
    expect(p.lines).toEqual([line(0), line(1)].map((l) => [l.account, l.role, l.usdcMicro, l.tinybar]));
  });

  test('whole HCS message stays within 1024 bytes; lines collapse to a count when needed', () => {
    for (const n of [0, 1, 3, 4, 8, 40]) {
      const p = closeDocketPayload(CASE, state(n, true));
      expect(hcsBytes(p)).toBeLessThanOrEqual(HCS_MAX_BYTES);
      if (!p.lines) expect(p.lineCount).toBe(n);
    }
    expect(closeDocketPayload(CASE, state(40, true)).lines).toBeUndefined();
  });
});
