import { z } from 'zod';
import { isPositiveDecimal, toAtomic } from './units.ts';

export const NETWORK = 'hedera:testnet' as const;
export const HBAR = '0.0.0';
export const USDC = '0.0.429274';
export const HBAR_DECIMALS = 8;
export const USDC_DECIMALS = 6;
export const TESTNET_MIRROR = 'https://testnet.mirrornode.hedera.com/api/v1';
export const IDENTITY_REGISTRY = { id: '0.0.7919997', evm: '0x8004a818bfb912233c491871b3d84c89a494bd9e' } as const;

/** Fiduciary's testnet deployment: fee payees and the CONSENT topic. Public ids, not secrets. */
export const FIDUCIARY_TESTNET = {
  auditorAccountId: '0.0.10349659',
  trusteeAccountId: '0.0.10349667',
  consentTopicId: '0.0.11716549',
} as const;

/** List prices in USD. */
export const LIST_PRICE_USD = { audit: '1.00', premortem: '0.05', enroll: '0.25', claim: '0.02' } as const;
export type PricedRoute = keyof typeof LIST_PRICE_USD;
/** Default per-tool caps: the list price, except premortem which allows 2x. */
export const DEFAULT_MAX_PRICE_USD: Record<PricedRoute, string> = { ...LIST_PRICE_USD, premortem: '0.10' };

const NUM = '(?:0|[1-9]\\d{0,15})';
export const ENTITY_ID = new RegExp(`^0\\.0\\.${NUM}$`);
export const SDK_TX_ID = new RegExp(`^(0\\.0\\.${NUM})@(\\d{1,19})\\.(\\d{1,9})$`);
export const MIRROR_TX_ID = new RegExp(`^(0\\.0\\.${NUM})-(\\d{1,19})-(\\d{1,9})$`);

export const EntityId = z.string().regex(ENTITY_ID, 'must be a Hedera id like 0.0.12345');
export const TxId = z
  .string()
  .refine((s) => SDK_TX_ID.test(s) || MIRROR_TX_ID.test(s), 'must be a Hedera transaction id like 0.0.123@1700000000.000000001');
const AtomicString = z
  .string()
  .regex(/^(0|[1-9]\d{0,18})$/, 'must be an integer string')
  .refine((v) => /^\d+$/.test(v) && BigInt(v) <= 9_223_372_036_854_775_807n, 'too large');
export const DEFAULT_MAX_ALLOWANCE = { hbarTinybars: '20000000000', usdcAtomic: '0' } as const;
const UsdCap = z
  .string()
  .regex(/^\d{1,4}(\.\d{1,6})?$/, 'must be a USD amount like "1.00"')
  .refine((s) => isPositiveDecimal(s, USDC_DECIMALS), 'must be positive');

export const optionsSchema = z
  .object({
    /** Fiduciary API origin. Falls back to the FIDUCIARY_URL env var at call time. */
    baseUrl: z.string().max(2048).optional(),
    auditorAccountId: EntityId.default(FIDUCIARY_TESTNET.auditorAccountId),
    trusteeAccountId: EntityId.default(FIDUCIARY_TESTNET.trusteeAccountId),
    consentTopicId: EntityId.default(FIDUCIARY_TESTNET.consentTopicId),
    /** Per-tool USD caps. A 402 asking more than this (in USDC, or HBAR at the network rate) is refused. */
    maxPriceUsd: z.object({ audit: UsdCap.optional(), premortem: UsdCap.optional(), enroll: UsdCap.optional(), claim: UsdCap.optional() }).strict().default({}),
    /**
     * Operator ceiling on the dormant allowances the model may grant the trustee. Defaults: 200 HBAR (the demo
     * enrollment size, about $10 at testnet rates) and 0 USDC, so stablecoin exposure is an explicit operator opt-in.
     */
    maxAllowance: z
      .object({ hbarTinybars: AtomicString.default(DEFAULT_MAX_ALLOWANCE.hbarTinybars), usdcAtomic: AtomicString.default(DEFAULT_MAX_ALLOWANCE.usdcAtomic) })
      .strict()
      .default(DEFAULT_MAX_ALLOWANCE),
    /** auto: USDC when the payer holds enough, else HBAR. */
    payWith: z.enum(['auto', 'USDC', 'HBAR']).default('auto'),
    /** Headroom on the HBAR cap for exchange-rate drift between our read and the seller's. */
    hbarRateSlippageBps: z.number().int().min(0).max(1000).default(200),
    auditTimeoutMs: z.number().int().min(1_000).max(900_000).default(180_000),
    auditPollMs: z.number().int().min(100).max(30_000).default(2_000),
    mirrorUrl: z.string().max(2048).default(TESTNET_MIRROR),
  })
  .strict();

export type FiduciaryPluginOptions = z.input<typeof optionsSchema>;
export type ResolvedOptions = z.output<typeof optionsSchema>;

const LOOPBACK = new Set(['localhost', '127.0.0.1', '[::1]']);

/** https only, except plain http on loopback for local development. Returns the origin + path without a trailing slash. */
export function safeBaseUrl(raw: string, what: string): string {
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    throw new Error(`${what} is not a valid URL`);
  }
  if (u.username || u.password) throw new Error(`${what} must not contain credentials`);
  if (u.search || u.hash) throw new Error(`${what} must not contain a query or fragment`);
  const local = u.protocol === 'http:' && LOOPBACK.has(u.hostname);
  if (u.protocol !== 'https:' && !local) throw new Error(`${what} must use https (http is only allowed on localhost)`);
  return `${u.origin}${u.pathname}`.replace(/\/+$/, '');
}

export function resolveOptions(input: FiduciaryPluginOptions = {}): ResolvedOptions {
  const o = optionsSchema.parse(input);
  if (o.baseUrl) o.baseUrl = safeBaseUrl(o.baseUrl, 'baseUrl');
  o.mirrorUrl = safeBaseUrl(o.mirrorUrl, 'mirrorUrl');
  if (o.auditorAccountId === o.trusteeAccountId) throw new Error('auditorAccountId and trusteeAccountId must differ');
  return o;
}

/** Resolved lazily so importing the default plugin never throws when FIDUCIARY_URL is unset. */
export function baseUrlOf(o: ResolvedOptions): string {
  const raw = o.baseUrl ?? process.env.FIDUCIARY_URL;
  if (!raw) throw new Error('Fiduciary base URL is not configured: pass createFiduciaryPlugin({ baseUrl }) or set FIDUCIARY_URL');
  return safeBaseUrl(raw, 'Fiduciary base URL');
}

export const capUsdMicro = (o: ResolvedOptions, route: PricedRoute) => toAtomic(o.maxPriceUsd[route] ?? DEFAULT_MAX_PRICE_USD[route], USDC_DECIMALS);
