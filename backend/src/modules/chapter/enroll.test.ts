import { describe, expect, test } from 'bun:test';
import { identityBinding } from './enroll.ts';

const log = { info: () => {}, warn: () => {}, error: () => {} };
const DESK = '0.0.10349677';
const DESK_EVM = '0x6131af4982aa6e089dc30b93a9f932f3e4a9fdfc';
const account = { account: DESK, alias: null, evm_address: DESK_EVM, created_timestamp: '1', key: { _type: 'ECDSA_SECP256K1', key: '024dad640aaedbfba368e39ebcb93ba9ff87c085783093f07cadecdb1cc7863dec' }, max_automatic_token_associations: 0, balance: { balance: 0, timestamp: '1', tokens: [] }, deleted: false };
const deps = (consent: boolean) => ({ getAccount: async () => account, findEnrollConsent: async () => (consent ? { ts: '1.0', seq: 1, txId: null } : null) });
const base = { accountId: DESK, agentId: '209', ownerAccount: '0.0.10349727' };

describe('identityBinding', () => {
  test('agentWallet equal to the account EVM address binds', async () => {
    expect(await identityBinding({ ...base, wallet: DESK_EVM.toUpperCase().replace('0X', '0x') }, log, deps(false))).toBe('AGENT_WALLET');
  });
  test('agentWallet in long-zero form binds', async () => {
    expect(await identityBinding({ ...base, wallet: '0x00000000000000000000000000000000009dec6d' }, log, deps(false))).toBe('AGENT_WALLET');
  });
  test('owner-paid ENROLL consent binds', async () => {
    expect(await identityBinding({ ...base, wallet: '0x195bb591b771d4bfbeb3167d2e358b5a5ef039bf' }, log, deps(true))).toBe('OWNER_CONSENT');
  });
  test("someone else's agentId with no wallet match and no owner consent is refused", async () => {
    expect(await identityBinding({ ...base, wallet: '0x195bb591b771d4bfbeb3167d2e358b5a5ef039bf' }, log, deps(false))).toBeNull();
    expect(await identityBinding({ ...base, wallet: '0x0000000000000000000000000000000000000000' }, log, deps(false))).toBeNull();
    expect(await identityBinding({ ...base, wallet: null, ownerAccount: null }, log, deps(true))).toBeNull();
  });
});
