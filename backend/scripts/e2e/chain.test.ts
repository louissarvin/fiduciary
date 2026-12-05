import { describe, expect, test } from 'bun:test';
import { auctionChainProblem, backendEnvChain, defaultBidders, envValue, faucetSteps, fundingProblem, HEDERA_USDC, hederaHolding, parseChain } from './chain.ts';

const HOOK = '0x00000000000000000000000000000000000000a1';
const hederaEnv = [
  'CCA_CHAIN=hedera',
  `CCA_HEDERA_CURRENCY=${HEDERA_USDC.evm}`,
  'CCA_HEDERA_CURRENCY_KIND="usd-stable"',
  `CCA_HEDERA_VALIDATION_HOOK=${HOOK}`,
  'CCA_MIN_BID_MICRO=1000000',
  'TRUSTEE_PRIVATE_KEY=never-read',
].join('\n');

describe('parseChain', () => {
  test('defaults to sepolia and rejects anything else', () => {
    expect(parseChain(undefined)).toBe('sepolia');
    expect(parseChain('hedera')).toBe('hedera');
    expect(() => parseChain('')).toThrow('--chain must be sepolia or hedera');
    expect(() => parseChain('mainnet')).toThrow('--chain must be sepolia or hedera');
  });

  test('Hedera bids from the owner and the auditor by default', () => {
    expect(defaultBidders('hedera')).toEqual(['HAIKU_OWNER', 'AUDITOR']);
    expect(defaultBidders('sepolia')).toEqual(['HAIKU_DESK', 'HAIKU_OWNER']);
  });
});

describe('fundingProblem', () => {
  const ok = { role: 'AUDITOR', address: '0x71', account: '0.0.10349659', usdc: '20.000000', hbar: '1189.2000', associated: true };
  test.each([
    [{ ...ok, account: null }, 'AUDITOR 0x71 has no Hedera account'],
    [{ ...ok, associated: false }, 'AUDITOR 0.0.10349659 is not associated with USDC 0.0.429274'],
    [{ ...ok, usdc: '1.500000' }, 'AUDITOR holds 1.500000 USDC, needs 2.000000'],
    [{ ...ok, hbar: '4.9000' }, 'AUDITOR holds 4.9000 HBAR, needs 5 for gas'],
    [{ role: 'AUDITOR', error: 'AUDITOR_PRIVATE_KEY not set' }, 'AUDITOR: AUDITOR_PRIVATE_KEY not set'],
  ])('hedera %#', (row, msg) => expect(fundingProblem(row, 'AUDITOR', 'hedera', 2_000_000n)).toBe(msg));

  test('a funded associated bidder passes; Sepolia ignores association and checks ETH', () => {
    expect(fundingProblem(ok, 'AUDITOR', 'hedera', 2_000_000n)).toBeNull();
    expect(fundingProblem(undefined, 'AUDITOR', 'hedera', 1n)).toBe('AUDITOR: no status from bidder-status.ts');
    expect(fundingProblem({ role: 'X', usdc: '9', eth: '0.0001' }, 'X', 'sepolia', 1_000_000n)).toBe('X holds 0.0001 ETH, needs 0.001 for gas');
    expect(fundingProblem({ role: 'X', usdc: '9', eth: '0.01' }, 'X', 'sepolia', 1_000_000n)).toBeNull();
  });
});

describe('faucetSteps', () => {
  test('an unassociated Hedera bidder is told to associate before the Circle faucet', () => {
    const s = faucetSteps('hedera', [{ role: 'HAIKU_OWNER', account: '0.0.10349727', associated: false, hbar: '10' }]);
    expect(s.indexOf('TokenAssociateTransaction for token 0.0.429274')).toBeLessThan(s.indexOf('https://faucet.circle.com'));
    expect(s).toContain('network Hedera Testnet, Send to 0.0.10349727');
    expect(s).toContain('HAIKU_OWNER (demo agent owner)');
  });

  test('associated Hedera and Sepolia bidders get only the faucet steps', () => {
    expect(faucetSteps('hedera', [{ role: 'AUDITOR', account: '0.0.5', associated: true }])).not.toContain('TokenAssociate');
    expect(faucetSteps('sepolia', [{ role: 'HAIKU_DESK', address: '0xab' }])).toContain('network Ethereum Sepolia, Send to 0xab');
  });
});

describe('hederaHolding', () => {
  const mirror = (routes: Record<string, unknown>) => async <T>(p: string) => (routes[p] ?? null) as T | null;
  test('reads account, HBAR and the USDC relationship', async () => {
    const h = await hederaHolding(
      mirror({
        '/api/v1/accounts/0x195b': { account: '0.0.10349727', balance: { balance: 186_901_077_891 } },
        '/api/v1/accounts/0.0.10349727/tokens?token.id=0.0.429274': { tokens: [{ token_id: '0.0.429274', balance: 20_000_000 }] },
      }),
      '0x195B',
    );
    expect(h).toEqual({ account: '0.0.10349727', hbar: '1869.0108', usdc: '20.000000', associated: true });
  });

  test('no relationship means not associated; no account means nothing else is read', async () => {
    const seen: string[] = [];
    const get = async <T>(p: string) => {
      seen.push(p);
      return (p.endsWith('/tokens?token.id=0.0.429274') ? { tokens: [] } : p.endsWith('0x01') ? { account: '0.0.9', balance: { balance: 1e8 } } : null) as T | null;
    };
    expect(await hederaHolding(get, '0x01')).toMatchObject({ account: '0.0.9', associated: false, usdc: '0.000000' });
    expect(await hederaHolding(get, '0x02')).toEqual({ account: null, hbar: '0', usdc: '0', associated: false });
    expect(seen.filter((p) => p.includes('0x02'))).toEqual(['/api/v1/accounts/0x02']);
  });
});

describe('auctionChainProblem', () => {
  test('refuses an auction on the other chain or in another currency', () => {
    expect(auctionChainProblem({ chainId: 11155111 }, 'hedera')).toContain('created this auction on sepolia, but this run is --chain hedera');
    expect(auctionChainProblem({ chainId: 296, currency: { address: '0x00000000000000000000000000000000004b1c1e' } }, 'hedera')).toContain('not USDC 0.0.429274');
    expect(auctionChainProblem({}, 'sepolia')).toContain('no chainId');
  });

  test('accepts the matching chain (USDC address compared case-insensitively)', () => {
    expect(auctionChainProblem({ chainId: 296, currency: { address: HEDERA_USDC.evm.toUpperCase().replace('0X', '0x') } }, 'hedera')).toBeNull();
    expect(auctionChainProblem({ chainId: 11155111, currency: null }, 'sepolia')).toBeNull();
  });
});

describe('backendEnvChain', () => {
  test('backend .env on the default chain blocks a Hedera run with the fix', () => {
    const r = backendEnvChain(`CCA_VALIDATION_HOOK=${HOOK}\nCCA_MIN_BID_MICRO=1000000`, 'hedera');
    expect(r.line).toBe('backend .env CCA_CHAIN=(unset: sepolia)');
    expect(r.problem).toContain(`set CCA_CHAIN=hedera CCA_HEDERA_CURRENCY=${HEDERA_USDC.evm}`);
  });

  test('a complete Hedera USDC config passes; a test currency or missing hook does not', () => {
    expect(backendEnvChain(hederaEnv, 'hedera').problem).toBeNull();
    const tusd = hederaEnv.replace(HEDERA_USDC.evm, '0xb2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2').replace('"usd-stable"', 'test');
    expect(backendEnvChain(tusd, 'hedera').problem).toContain('not USDC');
    expect(backendEnvChain(hederaEnv.replace(/^CCA_HEDERA_VALIDATION_HOOK=.*$/m, ''), 'hedera').problem).toContain('CCA_HEDERA_VALIDATION_HOOK is required');
    expect(backendEnvChain(null, 'sepolia').problem).toContain('not found');
  });

  test('envValue strips quotes and reads only the named key', () => {
    expect(envValue(hederaEnv, 'CCA_HEDERA_CURRENCY_KIND')).toBe('usd-stable');
    expect(envValue(hederaEnv, 'CCA_DURATION_MINUTES')).toBeUndefined();
  });
});
