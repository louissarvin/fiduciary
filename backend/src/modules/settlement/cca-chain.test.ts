import { describe, expect, test } from 'bun:test';
import { decodeAbiParameters } from 'viem';
import { toFunctionSelector } from 'viem';
import { resolvedCurrency } from './auction.ts';
import { VALIDATION_HOOK_INTERFACE_ID, hookProblem, type HookReading } from './cca.ts';
import {
  HEDERA_TESTNET_USDC,
  HEDERA_TESTNET_USDC_ID,
  HEDERA_USD_STABLE_ALLOWLIST,
  SEPOLIA,
  SEPOLIA_USDC,
  ccaConfig,
  chainDocketFields,
  fromUsdMicro,
  hederaFactoryFor,
  hederaProfile,
  htsReadinessProblem,
  isLongZero,
  minutesToBlocks,
  profileFor,
  q96ToUsdMicro,
  tickFor,
  toUsdMicro
} from './cca-chain.ts';
import { AUCTION_PARAMS_ABI, CCA, Q96, TICK, buildAuctionParams, encodeAuctionConfig, microUsdcToQ96, q96ToMicroUsdc, startBlockStale } from './cca-params.ts';
import { auctionCurrencyLabel, closeDocketPayload, proceedsNote } from './close.ts';
import type { AuctionState, CloseState } from './state.ts';

const TUSD = '0x557bd1524156d97a86fa87273e197a0d1981776f' as const;
const HTS_USDC = '0x0000000000000000000000000000000000068cda';
const HTS_FACTORY = '0x1111111111111111111111111111111111111111' as const;
const trustee = '0xdba5784e44747be4fa87605526733861711160cd' as const;
const hedera = hederaProfile(30n);

// Hooks are only read here; their params are verified on chain at create (verifyHook).
const SEP_HOOK = '0xe01459f2305524b7ea95DE5Ba910EdD43C882953' as const;
const HED_HOOK = '0x508Eb90733c404D14297842177DdadE7AcDcAabe' as const;
const sepEnv = { CCA_VALIDATION_HOOK: SEP_HOOK, CCA_MIN_BID_MICRO: '1000000' };
const hedEnv = { CCA_CHAIN: 'hedera', CCA_HEDERA_VALIDATION_HOOK: HED_HOOK, CCA_MIN_BID_MICRO: '1000000', CCA_HEDERA_CURRENCY: TUSD, CCA_HEDERA_CURRENCY_KIND: 'test' };

describe('ccaConfig', () => {
  test('defaults to Sepolia and ignores CCA_HEDERA_* keys', () => {
    for (const env of [sepEnv, { ...sepEnv, CCA_CHAIN: '' }, { ...sepEnv, CCA_CHAIN: 'sepolia', CCA_HEDERA_CURRENCY: HTS_USDC, CCA_HEDERA_CURRENCY_KIND: 'usd-stable' }]) {
      const c = ccaConfig(env);
      if (!c.ok) throw new Error(c.reason);
      expect(c.profile).toBe(SEPOLIA);
      expect(c.durationMinutes).toBe(60);
      expect(c.currency).toBeNull();
      expect(c.validationHook).toBe(SEP_HOOK);
      expect(c.minBidMicro).toBe(1_000_000n);
    }
  });
  test('every new auction needs a hook and a positive minimum, on both chains', () => {
    expect(ccaConfig({})).toMatchObject({ ok: false, reason: expect.stringContaining('CCA_MIN_BID_MICRO') });
    expect(ccaConfig({ CCA_MIN_BID_MICRO: '1000000' })).toMatchObject({ ok: false, reason: expect.stringContaining('CCA_VALIDATION_HOOK') });
    expect(ccaConfig({ ...sepEnv, CCA_MIN_BID_MICRO: '0' }).ok).toBe(false);
    expect(ccaConfig({ ...sepEnv, CCA_MIN_BID_MICRO: '' }).ok).toBe(false);
    // The Sepolia hook does not satisfy a Hedera auction.
    expect(ccaConfig({ ...hedEnv, CCA_HEDERA_VALIDATION_HOOK: '', CCA_VALIDATION_HOOK: SEP_HOOK })).toMatchObject({
      ok: false,
      reason: expect.stringContaining('CCA_HEDERA_VALIDATION_HOOK')
    });
    expect(ccaConfig({ ...hedEnv, CCA_MIN_BID_MICRO: undefined }).ok).toBe(false);
  });
  test('Hedera refuses without an explicit currency and kind', () => {
    expect(ccaConfig({ ...hedEnv, CCA_HEDERA_CURRENCY: undefined })).toMatchObject({ ok: false, reason: expect.stringContaining('CCA_HEDERA_CURRENCY') });
    expect(ccaConfig({ ...hedEnv, CCA_HEDERA_CURRENCY_KIND: undefined })).toMatchObject({ ok: false, reason: expect.stringContaining('KIND') });
    expect(ccaConfig({ ...hedEnv, CCA_HEDERA_CURRENCY_KIND: 'usd' }).ok).toBe(false);
    expect(ccaConfig({ ...sepEnv, CCA_CHAIN: 'base' }).ok).toBe(false);
  });
  test('HTS: only testnet USDC, and only once the auto-associating factory exists', () => {
    const usdc = { ...hedEnv, CCA_HEDERA_CURRENCY: HTS_USDC, CCA_HEDERA_CURRENCY_KIND: 'usd-stable' };
    expect(ccaConfig(usdc, HEDERA_USD_STABLE_ALLOWLIST, null)).toMatchObject({ ok: false, reason: expect.stringContaining('auto-associating') });
    const c = ccaConfig(usdc, HEDERA_USD_STABLE_ALLOWLIST, HTS_FACTORY);
    if (!c.ok) throw new Error(c.reason);
    expect(c.currency).toEqual({ address: HTS_USDC, kind: 'USD_STABLE' });
    // Any other HTS token is refused even with the factory and an allowlist entry.
    const other = '0x0000000000000000000000000000000000001234';
    expect(ccaConfig({ ...usdc, CCA_HEDERA_CURRENCY: other }, [other], HTS_FACTORY)).toMatchObject({ ok: false, reason: expect.stringContaining('0.0.429274') });
    expect(isLongZero(HTS_USDC)).toBe(true);
    expect(isLongZero(TUSD)).toBe(false);
  });
  test('factory per currency: canonical for ERC-20s, auto-associating for USDC', () => {
    expect(hederaFactoryFor(TUSD, HTS_FACTORY)).toEqual({ ok: true, factory: null });
    expect(hederaFactoryFor(HTS_USDC.toUpperCase().replace('0X', '0x'), HTS_FACTORY)).toEqual({ ok: true, factory: HTS_FACTORY });
    expect(hederaFactoryFor(HTS_USDC, null).ok).toBe(false);
  });
  test('usd-stable only for allowlisted tokens; the allowlist is testnet USDC only, so tUSD must be kind test', () => {
    expect(HEDERA_USD_STABLE_ALLOWLIST).toEqual([HEDERA_TESTNET_USDC]);
    expect(HEDERA_TESTNET_USDC).toBe(HTS_USDC);
    expect(BigInt(HEDERA_TESTNET_USDC)).toBe(BigInt(HEDERA_TESTNET_USDC_ID.split('.')[2]!));
    expect(ccaConfig({ ...hedEnv, CCA_HEDERA_CURRENCY_KIND: 'usd-stable' })).toMatchObject({ ok: false, reason: expect.stringContaining('allowlist') });
    const listed = ccaConfig({ ...hedEnv, CCA_HEDERA_CURRENCY: TUSD.toUpperCase().replace('0X', '0x'), CCA_HEDERA_CURRENCY_KIND: 'usd-stable' }, [TUSD]);
    expect(listed.ok && listed.currency?.kind).toBe('USD_STABLE');
  });
  test('Hedera with an ERC-20 test currency', () => {
    const c = ccaConfig({ ...hedEnv, CCA_HEDERA_GAS_BUDGET_HBAR: '12', CCA_DURATION_MINUTES: '10' });
    if (!c.ok) throw new Error(c.reason);
    expect(c.profile.chainId).toBe(296);
    expect(c.profile.gasBudgetWei).toBe(12n * 10n ** 18n);
    expect(c.currency).toEqual({ address: TUSD, kind: 'TEST' });
    expect(c.validationHook).toBe(HED_HOOK);
    expect(c.minBidMicro).toBe(1_000_000n);
    expect(minutesToBlocks(c.durationMinutes, c.profile)).toBe(300n);
  });
});

describe('hook verification (params read from chain)', () => {
  const good: HookReading = { hasCode: true, supportsValidationHook: true, requireEoaOwner: true, minBidAmount: 1_000_000n };
  const min6 = fromUsdMicro(1_000_000n, { decimals: 6 });
  test('IValidationHook interface id is the validate selector', () => {
    expect(VALIDATION_HOOK_INTERFACE_ID).toBe(toFunctionSelector('validate(uint256,uint128,address,address,bytes)'));
  });
  test('accepts a MinBidHook with the owner key check and the expected minimum', () => {
    expect(hookProblem(HED_HOOK, good, min6, 'CCA_HEDERA_VALIDATION_HOOK')).toBeNull();
  });
  test('refuses ZERO, codeless, non-hook, keyless-owner and wrong-minimum hooks', () => {
    const name = 'CCA_VALIDATION_HOOK';
    expect(hookProblem('0x0000000000000000000000000000000000000000', good, min6, name)).toContain('required');
    expect(hookProblem(SEP_HOOK, { ...good, hasCode: false }, min6, name)).toContain('no code');
    expect(hookProblem(SEP_HOOK, { ...good, supportsValidationHook: false }, min6, name)).toContain('IValidationHook');
    expect(hookProblem(SEP_HOOK, { ...good, requireEoaOwner: false }, min6, name)).toContain('EOA');
    expect(hookProblem(SEP_HOOK, { ...good, minBidAmount: 999_999n }, min6, name)).toContain('!= CCA_MIN_BID_MICRO');
  });
  test('an 18-dp currency needs an 18-dp minimum: a 6-dp minimum would be dust', () => {
    const min18 = fromUsdMicro(1_000_000n, { decimals: 18 });
    expect(min18).toBe(10n ** 18n);
    expect(hookProblem(HED_HOOK, good, min18, 'CCA_HEDERA_VALIDATION_HOOK')).toContain('!= CCA_MIN_BID_MICRO');
    expect(hookProblem(HED_HOOK, { ...good, minBidAmount: 10n ** 18n }, min18, 'CCA_HEDERA_VALIDATION_HOOK')).toBeNull();
  });
});

describe('HTS USDC readiness (read from chain before create)', () => {
  const ready = { factoryMaxAutoAssociations: -1, factoryRuntimeCanonical: true, trusteeMaxAutoAssociations: 0, trusteeAssociated: true };
  test('passes with an unlimited factory, canonical runtime and a trustee that accepts USDC', () => {
    expect(htsReadinessProblem(ready)).toBeNull();
    expect(htsReadinessProblem({ ...ready, trusteeAssociated: false, trusteeMaxAutoAssociations: -1 })).toBeNull();
  });
  test('refuses a factory without -1 (the canonical one has 0), foreign bytecode, or a trustee that cannot take the sweep', () => {
    expect(htsReadinessProblem({ ...ready, factoryMaxAutoAssociations: 0 })).toContain('need -1');
    expect(htsReadinessProblem({ ...ready, factoryMaxAutoAssociations: null })).toContain('need -1');
    expect(htsReadinessProblem({ ...ready, factoryRuntimeCanonical: false })).toContain('canonical');
    expect(htsReadinessProblem({ ...ready, trusteeAssociated: false, trusteeMaxAutoAssociations: 5 })).toContain('sweepCurrency');
  });
});

describe('auction route currency', () => {
  const row = (x: Partial<AuctionState>) => ({ phase: 'LIVE', attempts: 0, durationBlocks: '300', create: {}, bids: '0', checkpointedBids: '0', ...x }) as AuctionState;
  test('Sepolia rows are USDC; Hedera rows use the pinned currency once resolved', () => {
    expect(resolvedCurrency(row({}))).toBe(SEPOLIA_USDC);
    expect(resolvedCurrency(row({ chain: 'hedera', currency: { address: TUSD, kind: 'TEST' } }))).toBeNull();
    const c = resolvedCurrency(row({ chain: 'hedera', currency: { address: TUSD, kind: 'TEST', decimals: 18, symbol: 'T18' } }));
    expect(c).toEqual({ address: TUSD, kind: 'TEST', decimals: 18, symbol: 'T18' });
    // 0.5 per share at 18 dp shows as 0.500000, not 6-dp garbage.
    const q = ((5n * 10n ** 17n) * Q96) / 10n ** 18n;
    expect(q96ToUsdMicro(q - (q % tickFor(18)), c!, 'ceil')).toBe(500_000n);
  });
});

describe('profiles', () => {
  test('60 minutes is the old 300-block Sepolia default and 1800 Hedera blocks', () => {
    expect(minutesToBlocks(60, SEPOLIA)).toBe(300n);
    expect(minutesToBlocks(60, hedera)).toBe(1_800n);
    expect(minutesToBlocks(1, SEPOLIA)).toBe(5n);
    expect(() => minutesToBlocks(0, SEPOLIA)).toThrow();
  });
  test('Sepolia keeps its start lead and has no gas budget check', () => {
    expect(SEPOLIA.startDelayBlocks).toBe(5n);
    expect(SEPOLIA.startSafetyBlocks).toBe(3n);
    expect(SEPOLIA.gasBudgetWei).toBeNull();
    expect(profileFor(undefined)).toBe(SEPOLIA);
    expect(profileFor('hedera').gasBudgetWei).toBe(30n * 10n ** 18n);
  });
  test('Hedera start lead is about the same wall time', () => {
    expect(hedera.startDelayBlocks).toBe(30n);
    expect(startBlockStale(100n, 130n, hedera.startSafetyBlocks)).toBe(false);
    expect(startBlockStale(115n, 130n, hedera.startSafetyBlocks)).toBe(true);
  });
  test('explorer links', () => {
    expect(SEPOLIA.explorer.tx('0xab')).toBe('https://sepolia.etherscan.io/tx/0xab');
    expect(hedera.explorer.address(TUSD)).toBe(`https://hashscan.io/testnet/contract/${TUSD}`);
  });
});

describe('decimals-aware money', () => {
  test('6 dp is exactly the old USDC arithmetic', () => {
    expect(tickFor(6)).toBe(TICK);
    for (const micro of [0n, 99n, 100n, 250_000n, 500_000n, 1_234_567n, 2_000_000n]) {
      const q = microUsdcToQ96(micro);
      expect(q96ToUsdMicro(q, SEPOLIA_USDC, 'ceil')).toBe(q96ToMicroUsdc(q, 'ceil'));
      expect(q96ToUsdMicro(q, SEPOLIA_USDC, 'floor')).toBe(q96ToMicroUsdc(q, 'floor'));
      expect(toUsdMicro(micro, SEPOLIA_USDC)).toBe(micro);
    }
  });
  test('8 and 18 dp convert to micro-USD rounding down', () => {
    const c8 = { decimals: 8, kind: 'USD_STABLE' as const };
    const c18 = { decimals: 18, kind: 'TEST' as const };
    expect(toUsdMicro(12_345_678_99n, c8)).toBe(12_345_678n);
    expect(toUsdMicro(5n * 10n ** 18n + 1n, c18)).toBe(5_000_000n);
    expect(fromUsdMicro(500_000n, c18)).toBe(5n * 10n ** 17n);
    expect(tickFor(18)).toBe(Q96 / 10n ** 4n);
    // 0.5 per share at 18 dp reads back as 0.5 USD per share
    const q = (fromUsdMicro(500_000n, c18) * Q96) / 10n ** 18n;
    expect(q96ToUsdMicro(q - (q % tickFor(18)), c18, 'ceil')).toBe(500_000n);
  });
  test('decimals outside 6..18 are refused', () => {
    expect(() => tickFor(2)).toThrow();
    expect(() => toUsdMicro(1n, { decimals: 19, kind: 'USD_STABLE' })).toThrow();
  });
});

describe('auction params per chain', () => {
  const base = { trustee, supply: 100n * 10n ** 18n, floorMicroPerShare: 500_000n, duration: 50n, head: 1_000n };
  test('Sepolia (no market) is unchanged', () => {
    const p = buildAuctionParams(base);
    expect(p.currency).toBe(CCA.usdc);
    expect(p.startBlock).toBe(1_005n);
    expect(p.tickSpacing).toBe(TICK);
    expect(p.floorPrice).toBe(39_614_081_257_130_000n);
  });
  test('Hedera tUSD market uses its currency, tick and start lead', () => {
    const tick = tickFor(6);
    const p = buildAuctionParams({
      ...base,
      duration: minutesToBlocks(60, hedera),
      market: { currency: TUSD, floorAtomicPerShare: fromUsdMicro(500_000n, { decimals: 6 }), tick, startDelayBlocks: hedera.startDelayBlocks }
    });
    expect(p.currency).toBe(TUSD);
    expect(p.startBlock).toBe(1_030n);
    expect(p.endBlock).toBe(2_830n);
    // Same floor and required raise as the live Hedera run (49.999999 tUSD).
    expect(p.floorPrice).toBe(39_614_081_257_130_000n);
    expect(p.requiredCurrencyRaised).toBe(49_999_999n);
    const [d] = decodeAbiParameters(AUCTION_PARAMS_ABI, encodeAuctionConfig(p));
    expect(d.currency.toLowerCase()).toBe(TUSD);
  });
  test('18 dp currency raises in 18 dp units', () => {
    const c = { decimals: 18 };
    const p = buildAuctionParams({ ...base, market: { currency: TUSD, floorAtomicPerShare: fromUsdMicro(500_000n, c), tick: tickFor(18), startDelayBlocks: 30n } });
    expect(p.tickSpacing).toBe(Q96 / 10n ** 4n);
    expect(p.requiredCurrencyRaised).toBe(50n * 10n ** 18n - 1n);
  });
});

describe('labels', () => {
  const tusd = { address: TUSD, decimals: 6, symbol: 'tUSD', kind: 'TEST' as const };
  test('docket fields: none on Sepolia, TEST CURRENCY on a Hedera test token', () => {
    expect(chainDocketFields(SEPOLIA, SEPOLIA_USDC, '0xabc')).toEqual({});
    const f = chainDocketFields(hedera, tusd, '0xCd208a827C276Ded8b5cFa767b6925d421Ba4Cf9');
    expect(f).toMatchObject({ chain: 'hedera', currency: TUSD, currencySymbol: 'tUSD', currencyDecimals: 6, currencyLabel: 'TEST CURRENCY: tUSD counted as 1 USD' });
    expect(f.explorer).toContain('hashscan.io/testnet/contract/');
    expect(chainDocketFields(hedera, { ...tusd, kind: 'USD_STABLE' })).not.toHaveProperty('currencyLabel');
  });

  const sepoliaRow = { phase: 'SETTLED', proceedsMicro: '4999999', settle: { sweepCurrencyTx: '0xcee8' } } as unknown as AuctionState;
  const hederaRow = { ...sepoliaRow, chain: 'hedera', currency: { address: TUSD, kind: 'TEST', decimals: 6, symbol: 'tUSD' } } as AuctionState;
  test('ledger note is unchanged for Sepolia and labelled for Hedera test currency', () => {
    expect(proceedsNote(sepoliaRow)).toBe('estate credit for 4999999 micro-USDC CCA proceeds held by TRUSTEE on Sepolia (sweep 0xcee8)');
    expect(proceedsNote(null)).toBe('estate credit for ? micro-USDC CCA proceeds held by TRUSTEE on Sepolia (sweep n/a)');
    expect(proceedsNote(hederaRow)).toBe(
      'estate credit for 4999999 micro-USD of tUSD CCA proceeds held by TRUSTEE on Hedera (sweep 0xcee8); TEST CURRENCY: tUSD counted as 1 USD'
    );
  });
  test('CLOSE docket carries the label only for a test-currency auction', () => {
    const cs = { phase: 'FINALIZING', prevStatus: 'AUCTION', outerId: '0.0.1@1.2', lines: [], attempts: [] } as CloseState;
    expect(closeDocketPayload('c', cs, auctionCurrencyLabel(sepoliaRow))).not.toHaveProperty('currencyLabel');
    expect(closeDocketPayload('c', cs)).toEqual(closeDocketPayload('c', cs, auctionCurrencyLabel(sepoliaRow)));
    expect(closeDocketPayload('c', cs, auctionCurrencyLabel(hederaRow)).currencyLabel).toBe('TEST CURRENCY: tUSD counted as 1 USD');
  });
});
