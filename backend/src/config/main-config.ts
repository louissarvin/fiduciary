import { z } from 'zod';

const HederaId = z.string().regex(/^0\.0\.\d{1,10}$/);
const HexKey = z.string().regex(/^(0x)?[0-9a-fA-F]{64}$/);

const Env = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('production'),
  PORT: z.coerce.number().int().positive().optional(),
  APP_PORT: z.coerce.number().int().positive().default(3700),
  LOG_LEVEL: z.string().default('info'),
  PUBLIC_URL: z.url().default('http://localhost:3700'),
  WEB_URL: z.url().default('http://localhost:3000'),
  // Extra browser origins for CORS in production, comma-separated (scheme://host[:port]); WEB_URL is always allowed.
  WEB_ORIGINS: z.string().max(2000).optional(),
  // Comma-separated proxy IPs/CIDRs (or loopback, linklocal, uniquelocal) allowed to set X-Forwarded-For. Unset trusts none.
  TRUST_PROXY: z.string().max(500).optional(),
  DATABASE_URL: z.string().min(1),
  JWT_SECRET: z.string().min(32),

  // Mainnet is refused: every key, price and contract address below is testnet-only.
  HEDERA_NETWORK: z.literal('testnet'),
  MIRROR_URL: z.url().default('https://testnet.mirrornode.hedera.com'),
  HEDERA_RPC_URL: z.url().default('https://testnet.hashio.io/api'),

  AUDITOR_ACCOUNT_ID: HederaId,
  AUDITOR_PRIVATE_KEY: HexKey,
  TRUSTEE_ACCOUNT_ID: HederaId,
  TRUSTEE_PRIVATE_KEY: HexKey,

  HCS_LEDGER_TOPIC_ID: HederaId.optional(),
  HCS_OPINIONS_TOPIC_ID: HederaId.optional(),
  HCS_DOCKETS_TOPIC_ID: HederaId.optional(),
  HCS_HEARTBEATS_TOPIC_ID: HederaId.optional(),
  HCS_CONSENT_TOPIC_ID: HederaId.optional(),
  HCS_AUDIT_TRAIL_TOPIC_ID: HederaId.optional(),
  // HCS-1 topic holding Fiduciary's HCS-11 profile (scripts/publish-profile.ts).
  HCS_PROFILE_TOPIC_ID: HederaId.optional(),

  // Fiduciary's own ERC-8004 agent, printed by scripts/register-identity.ts. Ids start at 0.
  FIDUCIARY_AGENT_ID: z.string().regex(/^(0|[1-9]\d{0,14})$/).optional(),

  // Comma-separated accounts we operate (demo desks, owners), excluded from external audit counts.
  DEMO_ACCOUNTS: z.string().max(4000).optional(),

  // MinBidHook on Sepolia (scripts/out/min-bid-hook.json); unset keeps auctions hook-free.
  CCA_VALIDATION_HOOK: z.string().regex(/^0x[0-9a-fA-F]{40}$/).optional(),
  CCA_MIN_BID_MICRO: z.string().regex(/^\d{1,15}$/).optional(),

  // Chapter 11 auction chain (settlement/cca-chain.ts); Hedera needs an explicit currency and kind.
  CCA_CHAIN: z.enum(['sepolia', 'hedera']).default('sepolia'),
  CCA_DURATION_MINUTES: z.string().regex(/^\d{1,4}$/).optional(),
  CCA_HEDERA_CURRENCY: z.string().regex(/^0x[0-9a-fA-F]{40}$/).optional(),
  CCA_HEDERA_CURRENCY_KIND: z.enum(['usd-stable', 'test']).optional(),
  CCA_HEDERA_GAS_BUDGET_HBAR: z.string().regex(/^\d{1,4}$/).optional(),
  CCA_HEDERA_VALIDATION_HOOK: z.string().regex(/^0x[0-9a-fA-F]{40}$/).optional(),
  HAIKU_DESK_ACCOUNT_ID: HederaId.optional(),
  HAIKU_OWNER_ACCOUNT_ID: HederaId.optional(),

  // Third-party paid liveness check of a debtor endpoint (paidcheck.dev), informational in the Chapter decision.
  LIVENESS_CHECK_URL: z.url().default('https://api.paidcheck.dev/check'),
  LIVENESS_CHECK_PAY_TO: HederaId.default('0.0.10398276'),
  LIVENESS_CHECK_CAP_CENTS: z.coerce.number().int().min(1).max(10).default(5),

  X402_FACILITATOR_URL: z.url().default('https://api.testnet.blocky402.com'),
  X402_FALLBACK_FACILITATOR_URL: z.url().default('https://x402.org/facilitator'),

  GROQ_API_KEY: z.string().min(1),
  GROQ_MODEL: z.string().default('openai/gpt-oss-120b'),

  SEPOLIA_RPC_URL: z.url().default('https://ethereum-sepolia-rpc.publicnode.com'),

  // Demo knobs; production values are the spec defaults.
  // How long an agent in NOTICE (missed heartbeats) has to come back before a case can open.
  NOTICE_GRACE_SEC: z.coerce.number().int().positive().default(86400),
  CLAIMS_WINDOW_SEC: z.coerce.number().int().positive().default(600),
  HEARTBEAT_EVERY_SEC: z.coerce.number().int().positive().default(600),
  CONSENT_THRESHOLD_USD_MICRO: z.coerce.bigint().default(50_000_000n),
  WORKERS_ENABLED: z
    .enum(['true', 'false'])
    .default('true')
    .transform((v) => v === 'true'),
});

// Empty values count as unset so defaults apply.
const parsed = Env.safeParse(Object.fromEntries(Object.entries(process.env).filter(([, v]) => v !== '')));
if (!parsed.success) {
  // Names only: values may be secrets.
  const fields = [...new Set(parsed.error.issues.map((i) => i.path.join('.')))].join(', ');
  console.error(`FATAL: invalid environment: ${fields}`);
  process.exit(1);
}

export const env = parsed.data;
export const IS_DEV = env.NODE_ENV === 'development';
export const IS_TEST = env.NODE_ENV === 'test';
export const LISTEN_PORT = env.PORT ?? env.APP_PORT;

export const NETWORK = 'hedera:testnet' as const;
export const HEDERA_CHAIN_ID = 296;
export const USDC_TOKEN_ID = '0.0.429274';
export const USDC_DECIMALS = 6;

export const ERC8004_IDENTITY = '0x8004A818BFB912233c491871b3d84c89A494BD9e' as const;
export const ERC8004_REPUTATION = '0x8004B663056A597Dffe9eCcC1965A193B7388713' as const;
export const CHAINLINK_HBAR_USD = '0x59bC155EB6c6C415fE43255aF66EcF0523c92B4a' as const;
// Feed heartbeat is 24 h with 0.5% deviation; allow a margin before falling back to the mirror rate.
export const CHAINLINK_MAX_AGE_SEC = 26 * 3600;

// Accounts that fund everyone on testnet; tracing stops here.
export const NEUTRAL_ROOTS = new Set(['0.0.2', '0.0.11920', '0.0.11692', '0.0.98', '0.0.800', '0.0.801']);
export const FACILITATOR_PAYERS = new Set(['0.0.9185802', '0.0.7162784', '0.0.9839454']);
export const FEE_COLLECTOR = '0.0.802';

export const ERROR_LOG_MAX_RECORDS = 10000;
export const ERROR_LOG_CLEANUP_INTERVAL = '0 * * * *';
