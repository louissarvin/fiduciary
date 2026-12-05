import { z } from 'zod';

const HederaId = z.string().regex(/^0\.0\.\d{1,10}$/);
const HexKey = z.string().regex(/^(0x)?[0-9a-fA-F]{64}$/);
const Evm = z.string().regex(/^0x[0-9a-fA-F]{40}$/).transform((s) => s.toLowerCase() as `0x${string}`);

const Env = z.object({
  HOST: z.string().default('127.0.0.1'),
  PORT: z.coerce.number().int().positive().default(3800),
  PUBLIC_URL: z.url().optional(),
  DB_PATH: z.string().default('out/haiku-desk.sqlite'),
  LOG_LEVEL: z.string().default('info'),

  HAIKU_DESK_ACCOUNT_ID: HederaId,
  HAIKU_DESK_PRIVATE_KEY: HexKey,
  HAIKU_OWNER_ACCOUNT_ID: HederaId,
  HAIKU_OWNER_PRIVATE_KEY: HexKey,
  HAIKU_LEDGER_TOPIC_ID: HederaId.optional(),

  ADMIN_TOKEN: z.string().min(32),
  GROQ_API_KEY: z.string().min(1),
  GROQ_MODEL: z.string().default('openai/gpt-oss-120b'),

  FIDUCIARY_URL: z.url().default('http://localhost:3700'),
  TRUSTEE_ACCOUNT_ID: HederaId.default('0.0.10349667'),
  TRUSTEE_EVM: Evm.default('0xdba5784e44747be4fa87605526733861711160cd'),
  HEARTBEATS_TOPIC_ID: HederaId.default('0.0.11716548'),
  CONSENT_TOPIC_ID: HederaId.default('0.0.11716549'),
  HEARTBEAT_EVERY_SEC: z.coerce.number().int().positive().default(600),

  MIRROR_URL: z.url().default('https://testnet.mirrornode.hedera.com'),
  HEDERA_RPC_URL: z.url().default('https://testnet.hashio.io/api'),
  X402_FACILITATOR_URL: z.url().default('https://api.testnet.blocky402.com'),
  X402_FALLBACK_FACILITATOR_URL: z.url().default('https://x402.org/facilitator'),

  // Demo knobs
  SPEND_DOWN_KEEP_HBAR: z.coerce.number().positive().default(15),
  PETITION_RUNWAY_HOURS: z.coerce.number().positive().default(12),
});

export type Config = z.output<typeof Env>;

// Empty values count as unset so defaults apply.
const parsed = Env.safeParse(Object.fromEntries(Object.entries(process.env).filter(([, v]) => v !== '')));
if (!parsed.success) {
  // Names only: values may be secrets.
  const fields = [...new Set(parsed.error.issues.map((i) => i.path.join('.')))].join(', ');
  console.error(`FATAL: invalid environment: ${fields}`);
  process.exit(1);
}

export const env = parsed.data;
export const NETWORK = 'hedera:testnet' as const;
export const HBAR = '0.0.0';
export const USDC = '0.0.429274';
export const ERC8004_IDENTITY = '0x8004A818BFB912233c491871b3d84c89A494BD9e' as const;
export const HEDERA_CHAIN_ID = 296;

export const PACK_CREDITS = 10;
export const PRICE_CENTS = { haiku: 5n, credit: 10n } as const;
export const PRICE_USD = { haiku: '0.05', pack: '1.00' } as const;
