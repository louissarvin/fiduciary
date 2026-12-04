import { isAddress, type Address } from 'viem';
import { z } from 'zod';
import { CCA, Q96, SHARE_UNIT, START_DELAY_BLOCKS, START_SAFETY_BLOCKS } from './cca-params.ts';

// Which chain the CCA runs on. Factory, lens and Permit2 sit at the same addresses on Sepolia and Hedera testnet
// (replayed CREATE2, backend/scripts/out/cca-hedera-deploy.json); only the currency, block time and gas differ.

export type CcaChainName = 'sepolia' | 'hedera';
/** USD_STABLE converts 1:1 to USD; TEST does too but every docket line says TEST CURRENCY. */
export type CurrencyKind = 'USD_STABLE' | 'TEST';

export interface CcaCurrency {
  address: Address;
  decimals: number;
  symbol: string;
  kind: CurrencyKind;
}

export interface CcaProfile {
  chain: CcaChainName;
  chainId: number;
  blocksPerHour: bigint;
  startDelayBlocks: bigint;
  startSafetyBlocks: bigint;
  /** Native balance the trustee must hold before creating; null skips the check. */
  gasBudgetWei: bigint | null;
  explorer: { tx: (hash: string) => string; address: (a: string) => string };
}

export const SEPOLIA_USDC: CcaCurrency = { address: CCA.usdc, decimals: 6, symbol: 'USDC', kind: 'USD_STABLE' };

export const SEPOLIA: CcaProfile = {
  chain: 'sepolia',
  chainId: 11155111,
  blocksPerHour: 300n, // 12 s slots
  startDelayBlocks: START_DELAY_BLOCKS,
  startSafetyBlocks: START_SAFETY_BLOCKS,
  gasBudgetWei: null,
  explorer: { tx: (h) => `https://sepolia.etherscan.io/tx/${h}`, address: (a) => `https://sepolia.etherscan.io/address/${a}` }
};

const HBAR_WEI = 10n ** 18n; // the relay reports balances in weibars

/**
 * Hedera block.number is the record-file index ("not recommended", docs.hedera.com/evm/development/deploying.md),
 * about 2 s apart (43919997..43920037 took ~80 s in our run), so durations are approximate wall-clock time.
 */
export function hederaProfile(gasBudgetHbar: bigint): CcaProfile {
  return {
    chain: 'hedera',
    chainId: 296,
    blocksPerHour: 1_800n,
    // Same ~60 s lead as Sepolia; create alone is 3.9M gas and lands a few blocks later.
    startDelayBlocks: 30n,
    startSafetyBlocks: 15n,
    gasBudgetWei: gasBudgetHbar * HBAR_WEI,
    explorer: {
      // HashScan links by consensus timestamp; the mirror resolves an EVM hash directly.
      tx: (h) => `https://testnet.mirrornode.hedera.com/api/v1/contracts/results/${h}`,
      address: (a) => `https://hashscan.io/testnet/contract/${a}`
    }
  };
}

export const profileFor = (chain: CcaChainName | undefined, gasBudgetHbar = DEFAULT_HEDERA_GAS_BUDGET_HBAR) =>
  chain === 'hedera' ? hederaProfile(gasBudgetHbar) : SEPOLIA;

/** Wall-clock minutes to blocks on this chain, rounded up, at least 2 (flatSteps minimum). */
export function minutesToBlocks(minutes: number, p: CcaProfile) {
  if (!Number.isInteger(minutes) || minutes <= 0) throw new Error('duration minutes must be a positive integer');
  const b = (BigInt(minutes) * p.blocksPerHour + 59n) / 60n;
  return b < 2n ? 2n : b;
}

// HTS tokens surface on the EVM as long-zero facades.
export const isLongZero = (a: string) => /^0x0{24}/i.test(a);

/** Circle testnet USDC, HTS token 0.0.429274 (6 dp, no KYC key, no custom fees). */
export const HEDERA_TESTNET_USDC: Address = '0x0000000000000000000000000000000000068cda';
export const HEDERA_TESTNET_USDC_ID = '0.0.429274';

export const DEFAULT_DURATION_MINUTES = 60;
export const DEFAULT_HEDERA_GAS_BUDGET_HBAR = 30n;

const optAddr = z
  .string()
  .optional()
  .transform((v) => (v ? v : undefined))
  .refine((v) => v === undefined || isAddress(v, { strict: false }), 'not an address');

const CcaEnv = z.object({
  CCA_CHAIN: z
    .string()
    .optional()
    .transform((v) => v || 'sepolia')
    .pipe(z.enum(['sepolia', 'hedera'])),
  CCA_DURATION_MINUTES: z
    .string()
    .optional()
    .transform((v) => v || String(DEFAULT_DURATION_MINUTES))
    .pipe(z.string().regex(/^\d{1,4}$/))
    .transform(Number),
  CCA_HEDERA_CURRENCY: optAddr,
  CCA_HEDERA_CURRENCY_KIND: z
    .string()
    .optional()
    .transform((v) => (v ? v : undefined))
    .pipe(z.enum(['usd-stable', 'test']).optional()),
  CCA_HEDERA_GAS_BUDGET_HBAR: z
    .string()
    .optional()
    .transform((v) => v || String(DEFAULT_HEDERA_GAS_BUDGET_HBAR))
    .pipe(z.string().regex(/^\d{1,4}$/))
    .transform(BigInt),
  CCA_HEDERA_VALIDATION_HOOK: optAddr,
  CCA_VALIDATION_HOOK: optAddr,
  CCA_MIN_BID_MICRO: z
    .string()
    .optional()
    .transform((v) => (v ? v : undefined))
    .pipe(z.string().regex(/^[1-9]\d{0,14}$/, 'must be a positive integer').optional())
    .transform((v) => (v === undefined ? undefined : BigInt(v)))
});

/** Hedera tokens that may be valued 1:1 as USD (kind usd-stable): only Circle's testnet USDC; our own tUSD is a test currency. */
export const HEDERA_USD_STABLE_ALLOWLIST: readonly Address[] = [HEDERA_TESTNET_USDC];

/**
 * Canonical CCA factory bytecode deployed through a HAPI-created deployer with maxAutomaticTokenAssociations -1 and no admin
 * key (scripts/out/cca-hedera-usdc-setup.json). EVM-created contracts inherit the creator's setting, so its auctions can
 * receive HTS USDC; the canonical factory's auctions get 0 and revert TOKEN_NOT_ASSOCIATED_TO_ACCOUNT.
 */
export const HEDERA_USDC_CCA_FACTORY: Address | null = '0x380bc54F14dFa24B077a477b54cDA044936566e7';

/** Factory for a Hedera currency: canonical (null) for ERC-20s, the auto-associating one for testnet USDC, refused otherwise. */
export function hederaFactoryFor(
  currency: string,
  htsFactory: Address | null = HEDERA_USDC_CCA_FACTORY
): { ok: true; factory: Address | null } | { ok: false; reason: string } {
  if (!isLongZero(currency)) return { ok: true, factory: null };
  if (currency.toLowerCase() !== HEDERA_TESTNET_USDC) {
    return { ok: false, reason: `HTS token ${currency} cannot be CCA currency: only testnet USDC 0.0.429274 has an auto-associating factory` };
  }
  if (!htsFactory) return { ok: false, reason: 'HTS USDC needs the auto-associating CCA factory (bun scripts/cca-hedera-usdc-setup.ts factory)' };
  return { ok: true, factory: htsFactory };
}

/** On-chain facts an HTS USDC auction depends on, read before anything is deployed. */
export interface HtsReadiness {
  factoryMaxAutoAssociations: number | null;
  factoryRuntimeCanonical: boolean;
  trusteeMaxAutoAssociations: number | null;
  trusteeAssociated: boolean;
}

/** Why an HTS USDC auction must not be created, or null. Bids would revert without -1; the sweep needs the trustee to accept USDC. */
export function htsReadinessProblem(r: HtsReadiness): string | null {
  if (r.factoryMaxAutoAssociations !== -1) return `CCA factory maxAutomaticTokenAssociations is ${r.factoryMaxAutoAssociations}, need -1 so its auctions accept USDC`;
  if (!r.factoryRuntimeCanonical) return 'CCA factory runtime differs from the canonical Uniswap factory';
  if (!r.trusteeAssociated && r.trusteeMaxAutoAssociations !== -1) return 'trustee is not associated with USDC and lacks unlimited auto-association; sweepCurrency would revert';
  return null;
}

export type CcaConfig =
  | {
      ok: true;
      profile: CcaProfile;
      durationMinutes: number;
      currency: Omit<CcaCurrency, 'decimals' | 'symbol'> | null;
      /** Required MinBidHook on the auction's chain; its params are verified on chain at create. */
      validationHook: Address;
      /** Expected hook minimum in micro-USD, converted to currency units with the resolved decimals. */
      minBidMicro: bigint;
    }
  | { ok: false; reason: string };

/**
 * Auction chain config from env. Every new auction needs a validation hook and CCA_MIN_BID_MICRO: without one, any
 * owner (even a keyless address) can win the identity. Sepolia ignores CCA_HEDERA_* keys. Hedera refuses to run
 * without an explicit currency and kind, refuses HTS tokens other than testnet USDC, and values only allowlisted tokens as USD.
 */
export function ccaConfig(
  src: Record<string, unknown> = process.env,
  usdStableAllowlist: readonly Address[] = HEDERA_USD_STABLE_ALLOWLIST,
  htsFactory: Address | null = HEDERA_USDC_CCA_FACTORY
): CcaConfig {
  const r = CcaEnv.safeParse(src);
  if (!r.success) return { ok: false, reason: `CCA env: ${r.error.issues.map((i) => `${i.path.join('.')} ${i.message}`).join('; ')}` };
  const e = r.data;
  if (!e.CCA_MIN_BID_MICRO) return { ok: false, reason: 'CCA_MIN_BID_MICRO is required (the hook minimum in micro-USD)' };
  if (e.CCA_CHAIN === 'sepolia') {
    if (!e.CCA_VALIDATION_HOOK) return { ok: false, reason: 'CCA_VALIDATION_HOOK is required for new auctions' };
    return {
      ok: true,
      profile: SEPOLIA,
      durationMinutes: e.CCA_DURATION_MINUTES,
      currency: null,
      validationHook: e.CCA_VALIDATION_HOOK as Address,
      minBidMicro: e.CCA_MIN_BID_MICRO
    };
  }
  if (!e.CCA_HEDERA_VALIDATION_HOOK) return { ok: false, reason: 'CCA_HEDERA_VALIDATION_HOOK is required for new Hedera auctions' };
  if (!e.CCA_HEDERA_CURRENCY) return { ok: false, reason: 'CCA_CHAIN=hedera needs CCA_HEDERA_CURRENCY (an EVM ERC-20; there is no default)' };
  if (!e.CCA_HEDERA_CURRENCY_KIND) return { ok: false, reason: 'CCA_HEDERA_CURRENCY_KIND must be usd-stable or test' };
  const f = hederaFactoryFor(e.CCA_HEDERA_CURRENCY, htsFactory);
  if (!f.ok) return f;
  const currency = e.CCA_HEDERA_CURRENCY.toLowerCase();
  if (e.CCA_HEDERA_CURRENCY_KIND === 'usd-stable' && !usdStableAllowlist.some((a) => a.toLowerCase() === currency)) {
    return { ok: false, reason: `${e.CCA_HEDERA_CURRENCY} is not on the Hedera usd-stable allowlist; set CCA_HEDERA_CURRENCY_KIND=test` };
  }
  return {
    ok: true,
    profile: hederaProfile(e.CCA_HEDERA_GAS_BUDGET_HBAR),
    durationMinutes: e.CCA_DURATION_MINUTES,
    currency: { address: e.CCA_HEDERA_CURRENCY as Address, kind: e.CCA_HEDERA_CURRENCY_KIND === 'usd-stable' ? 'USD_STABLE' : 'TEST' },
    validationHook: e.CCA_HEDERA_VALIDATION_HOOK as Address,
    minBidMicro: e.CCA_MIN_BID_MICRO
  };
}

/** Q96 price per smallest share unit for one tick of 0.0001 currency per whole share; Q96 / 1e16 at 6 dp. */
export function tickFor(decimals: number) {
  assertDecimals(decimals);
  return (Q96 * 10n ** BigInt(decimals)) / 10n ** 22n;
}

export function assertDecimals(decimals: number) {
  if (!Number.isInteger(decimals) || decimals < 6 || decimals > 18) throw new Error(`currency decimals ${decimals} outside 6..18`);
}

/** Currency atomic units to micro-USD, rounded down. */
export function toUsdMicro(atomic: bigint, c: Pick<CcaCurrency, 'decimals' | 'kind'>) {
  assertDecimals(c.decimals);
  return (atomic * 1_000_000n) / 10n ** BigInt(c.decimals);
}

/** Micro-USD to currency atomic units, rounded down. */
export function fromUsdMicro(micro: bigint, c: Pick<CcaCurrency, 'decimals'>) {
  assertDecimals(c.decimals);
  return (micro * 10n ** BigInt(c.decimals)) / 1_000_000n;
}

/** Q96 price to micro-USD per whole share; floor reads snapped prices one unit low, so displays use ceil. */
export function q96ToUsdMicro(q96: bigint, c: Pick<CcaCurrency, 'decimals' | 'kind'>, round: 'floor' | 'ceil' = 'ceil') {
  const atomic = round === 'floor' ? (q96 * SHARE_UNIT) / Q96 : (q96 * SHARE_UNIT + Q96 - 1n) / Q96;
  if (c.decimals === 6) return atomic;
  const scale = 10n ** BigInt(c.decimals - 6);
  return round === 'floor' ? atomic / scale : (atomic + scale - 1n) / scale;
}

/** Docket fields for a non-Sepolia auction (compact: HCS caps a message at 1024 bytes); Sepolia payloads stay exactly as before. */
export function chainDocketFields(p: CcaProfile, c: CcaCurrency, auction?: string): Record<string, unknown> {
  if (p.chain === 'sepolia') return {};
  return {
    chain: p.chain,
    currency: c.address,
    currencySymbol: c.symbol,
    currencyDecimals: c.decimals,
    ...(c.kind === 'TEST' ? { currencyLabel: testCurrencyLabel(c.symbol) } : {}),
    ...(auction ? { explorer: p.explorer.address(auction) } : {})
  };
}

export const testCurrencyLabel = (symbol: string) => `TEST CURRENCY: ${symbol} counted as 1 USD`;
