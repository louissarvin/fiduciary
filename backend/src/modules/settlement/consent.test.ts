import { describe, expect, test } from 'bun:test';
import { consentFloor, consentMessage, currentOwnerAccount, matchesClose } from './consent.ts';

describe('close consent binding', () => {
  test('request with a waterfall hash needs the same hash', () => {
    expect(matchesClose(consentMessage('c1', 'h1'), 'c1', 'h1')).toBe(true);
    expect(matchesClose(consentMessage('c1', 'h2'), 'c1', 'h1')).toBe(false);
    expect(matchesClose(consentMessage('c1'), 'c1', 'h1')).toBe(false);
  });
  test('request without a hash still accepts the old body', () => {
    expect(matchesClose({ caseId: 'c1', decision: 'CLOSE', approve: true }, 'c1', null)).toBe(true);
    expect(matchesClose(consentMessage('c1', 'h1'), 'c1', null)).toBe(true);
  });
  test('wrong case or no approval never matches', () => {
    expect(matchesClose(consentMessage('c2', 'h1'), 'c1', 'h1')).toBe(false);
    expect(matchesClose({ caseId: 'c1', decision: 'CLOSE', approve: false }, 'c1', null)).toBe(false);
    expect(matchesClose('junk', 'c1', null)).toBe(false);
  });
  test('message template carries the hash only when given', () => {
    expect(consentMessage('c1')).toEqual({ caseId: 'c1', decision: 'CLOSE', approve: true });
    expect(consentMessage('c1', 'h')).toEqual({ caseId: 'c1', decision: 'CLOSE', approve: true, waterfallHash: 'h' });
  });
});

describe('consent floor', () => {
  const createdAt = new Date(1_796_400_000_000);
  test('a consent older than the latest request is too old, whatever the caller asked', () => {
    expect(consentFloor(1_796_300_000, { consensusTs: '1796399998.123456789', createdAt })).toBe('1796399998.123456789');
  });
  test('without a docket consensus time the request write time minus skew is the floor', () => {
    expect(consentFloor(1_796_300_000, { consensusTs: null, createdAt })).toBe('1796399995.000000000');
  });
  test('a later caller floor still wins, and no request falls back to it', () => {
    expect(consentFloor(1_796_500_000, { consensusTs: '1796399998.1', createdAt })).toBe('1796500000.000000000');
    expect(consentFloor(1_796_300_000, null)).toBe('1796300000.000000000');
  });
});

describe('current owner account', () => {
  const OWNER = '0x195bb591b771d4bfbeb3167d2e358b5a5ef039bf';
  const NEW = '0x00000000000000000000000000000000000000aa';
  const deps = (evm: string) => ({ ownerOf: async () => evm.toUpperCase().replace('0X', '0x'), accountByEvm: async (e: string) => (e === NEW ? '0.0.170' : '0.0.999') });
  test('unchanged NFT owner uses the enrollment account', async () => {
    expect(await currentOwnerAccount('209', { owner: OWNER, ownerAccount: '0.0.10349727' }, deps(OWNER))).toBe('0.0.10349727');
  });
  test('a transferred NFT resolves the new owner, so the old owner can no longer consent', async () => {
    expect(await currentOwnerAccount('209', { owner: OWNER, ownerAccount: '0.0.10349727' }, deps(NEW))).toBe('0.0.170');
  });
  test('registry errors propagate so the caller fails closed', async () => {
    await expect(currentOwnerAccount('209', null, { ownerOf: async () => { throw new Error('rpc down'); }, accountByEvm: async () => null })).rejects.toThrow('rpc down');
  });
});
