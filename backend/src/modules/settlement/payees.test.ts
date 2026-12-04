import { describe, expect, test } from 'bun:test';
import { escrowUnpayable, successorUnsafe, unpayable, type PayLine } from './payees.ts';

const ok = { deleted: false, receiver_sig_required: false, max_automatic_token_associations: 0 };

describe('payee checks', () => {
  test('flags payees that would fail the atomic batch', () => {
    expect(unpayable({ account: '0.0.5', acct: ok, usdc: false, usdcAssociated: false })).toBeNull();
    expect(unpayable({ account: '0x00000000000000000000000000000000000000aa', acct: ok, usdc: false, usdcAssociated: false })).toBe('no Hedera account');
    expect(unpayable({ account: '0.0.5', acct: null, usdc: false, usdcAssociated: false })).toBe('account not on mirror');
    expect(unpayable({ account: '0.0.5', acct: { ...ok, deleted: true }, usdc: false, usdcAssociated: false })).toBe('account deleted');
    expect(unpayable({ account: '0.0.5', acct: { ...ok, receiver_sig_required: true }, usdc: false, usdcAssociated: false })).toBe('receiver signature required');
    expect(unpayable({ account: '0.0.5', acct: ok, usdc: true, usdcAssociated: false })).toBe('not associated with USDC');
    expect(unpayable({ account: '0.0.5', acct: ok, usdc: true, usdcAssociated: true })).toBeNull();
    expect(unpayable({ account: '0.0.5', acct: { ...ok, max_automatic_token_associations: -1 }, usdc: true, usdcAssociated: false })).toBeNull();
  });

  test('unpayable lines go to the trustee as ESCROW with the original payee kept', () => {
    const lines: PayLine[] = [
      { account: '0.0.1', role: 'FEE', usdMicro: 5n, usdcMicro: 5n, tinybar: 0n },
      { account: '0.0.7', role: 'CUSTOMER', claimId: 'c1', usdMicro: 10n, usdcMicro: 10n, tinybar: 0n },
      { account: '0.0.8', role: 'SUPPLIER', claimId: 'c2', usdMicro: 3n, usdcMicro: 0n, tinybar: 30n }
    ];
    const out = escrowUnpayable(lines, new Map([['0.0.7', 'receiver signature required'], ['0.0.8', null]]), '0.0.1');
    expect(out[0]).toEqual(lines[0]!);
    expect(out[1]).toEqual({ account: '0.0.1', role: 'ESCROW', claimId: 'c1', usdMicro: 10n, usdcMicro: 10n, tinybar: 0n, escrowFor: '0.0.7', escrowReason: 'receiver signature required' });
    expect(out[2]).toEqual(lines[2]!);
    expect(out.reduce((s, l) => s + l.usdcMicro, 0n)).toBe(15n);
  });
});

describe('successor checks', () => {
  const to = '0x1111111111111111111111111111111111111111' as const;
  test('an EOA with or without a Hedera account is safe', () => {
    expect(successorUnsafe({ to, sepoliaCode: undefined, hederaContract: false, hederaAccount: null })).toBeNull();
    expect(successorUnsafe({ to, sepoliaCode: '0x', hederaContract: false, hederaAccount: { deleted: false } })).toBeNull();
    // EIP-7702 delegation designator.
    expect(successorUnsafe({ to, sepoliaCode: `0xef0100${'22'.repeat(20)}`, hederaContract: false, hederaAccount: null })).toBeNull();
  });
  test('contracts, deleted accounts and long-zero addresses are refused', () => {
    expect(successorUnsafe({ to, sepoliaCode: '0x6080604052', hederaContract: false, hederaAccount: null })).toBe('successor is a contract on Sepolia');
    expect(successorUnsafe({ to, sepoliaCode: '0x', hederaContract: true, hederaAccount: null })).toBe('successor address is a contract on Hedera');
    expect(successorUnsafe({ to, sepoliaCode: '0x', hederaContract: false, hederaAccount: { deleted: true } })).toBe('successor Hedera account is deleted');
    expect(successorUnsafe({ to: '0x0000000000000000000000000000000000001234', sepoliaCode: '0x', hederaContract: false, hederaAccount: null })).toBe('successor is a long-zero address');
  });
});
