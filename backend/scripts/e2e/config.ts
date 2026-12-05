import { existsSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { defaultBidders, parseChain, type ChainName } from './chain.ts';
import { parseBid, parseTimeouts, type BidSpec } from './math.ts';

const ROLE = /^[A-Z][A-Z0-9_]*$/;
const ACCOUNT = /^0\.0\.\d{1,10}$/;

export type Config = {
  desk: string;
  /** Chain the case's CCA must run on; the backend picks it from its own CCA_CHAIN, the runner only verifies. */
  chain: ChainName;
  repo: string;
  backendDir: string;
  demoDir: string;
  e2eDir: string;
  deskHome: string;
  deskEnvFile: string;
  backendEnvFile: string;
  deskUrl: string;
  deskPort: number;
  proxyPort: number;
  fiduciaryUrl: string;
  mirrorUrl: string;
  outFile: string;
  tunnelLog: string;
  buyers: string[];
  salesPerBuyer: number;
  everySec: number;
  payableHbar: number;
  auditor: string;
  trustee: string;
  minGoingConcernMicro: bigint;
  keepHbar: number | null;
  coSign: boolean;
  fakeClaimHbar: number;
  fakeClaimNote: string;
  bidders: [string, string];
  bids: [BidSpec, BidSpec];
  minBidMicro: bigint;
  /** USDC each bidder should hold before the case starts (fundUsdc); bids re-check the exact size. */
  fundUsdcMicro: bigint;
  timeouts: Record<string, number>;
};

const num = (v: string | undefined, d: number, min: number, max: number, name: string) => {
  const n = v === undefined || v === '' ? d : Number(v);
  if (!(n >= min && n <= max)) throw new Error(`${name} must be between ${min} and ${max}`);
  return n;
};

/** Reads one non-secret key from a desk .env without loading the rest into this process. */
function envFileValue(path: string, key: string) {
  if (!existsSync(path)) return undefined;
  return readFileSync(path, 'utf8').match(new RegExp(`^${key}=(.*)$`, 'm'))?.[1]?.trim();
}

export function loadConfig(desk: string, env: Record<string, string | undefined>, portArg?: string, chainArg?: string): Config {
  if (!/^[a-z0-9_-]{1,32}$/i.test(desk)) throw new Error('desk must be an instance name like desk3');
  const e2eDir = import.meta.dir;
  const backendDir = resolve(e2eDir, '../..');
  const repo = resolve(backendDir, '..');
  const demoDir = join(repo, 'demo-agent');
  const deskHome = join(demoDir, 'instances', desk);
  const deskEnvFile = join(deskHome, '.env');
  if (!existsSync(deskEnvFile)) throw new Error(`${deskEnvFile} not found`);
  const deskPort = num(portArg ?? env.E2E_DESK_PORT ?? envFileValue(deskEnvFile, 'PORT'), NaN, 1, 65_535, 'desk port');
  const buyers = (env.E2E_BUYERS ?? 'BUYER_1,BUYER_2,BUYER_3').split(',').map((s) => s.trim()).filter(Boolean);
  if (!buyers.length || !buyers.every((b) => ROLE.test(b))) throw new Error('E2E_BUYERS must be role names like BUYER_1,BUYER_2');
  const chain = parseChain(chainArg ?? env.E2E_CHAIN);
  const [defA, defB] = defaultBidders(chain);
  const bidders: [string, string] = [env.E2E_BIDDER_A ?? defA, env.E2E_BIDDER_B ?? defB];
  if (!bidders.every((b) => ROLE.test(b)) || bidders[0] === bidders[1]) throw new Error('E2E_BIDDER_A and E2E_BIDDER_B must be two different role names');
  const auditor = env.E2E_AUDITOR ?? '0.0.10349659';
  const trustee = env.E2E_TRUSTEE ?? '0.0.10349667';
  if (!ACCOUNT.test(auditor) || !ACCOUNT.test(trustee)) throw new Error('E2E_AUDITOR and E2E_TRUSTEE must be account ids');
  const out = join(backendDir, 'scripts', 'out');
  const minBidMicro = BigInt(Math.round(num(env.E2E_MIN_BID_USDC, 1, 0, 1000, 'E2E_MIN_BID_USDC') * 1e6)); // MinBidHook minBidAmount
  const fundUsdcMicro = BigInt(Math.round(num(env.E2E_FUND_USDC, 5, 0, 1000, 'E2E_FUND_USDC') * 1e6));
  return {
    desk,
    chain,
    repo,
    backendDir,
    demoDir,
    e2eDir,
    deskHome,
    deskEnvFile,
    backendEnvFile: join(backendDir, '.env'),
    deskUrl: `http://127.0.0.1:${deskPort}`,
    deskPort,
    proxyPort: num(env.E2E_PROXY_PORT, deskPort + 1, 1, 65_535, 'E2E_PROXY_PORT'),
    fiduciaryUrl: (env.E2E_FIDUCIARY_URL ?? 'http://localhost:3700').replace(/\/$/, ''),
    mirrorUrl: 'https://testnet.mirrornode.hedera.com',
    outFile: join(out, `e2e-${desk}.json`),
    tunnelLog: join(out, `e2e-${desk}-tunnel.log`),
    buyers,
    salesPerBuyer: num(env.E2E_SALES_PER_BUYER, 12, 1, 100, 'E2E_SALES_PER_BUYER'),
    everySec: num(env.E2E_EVERY_SEC, 40, 0, 3600, 'E2E_EVERY_SEC'),
    payableHbar: num(env.E2E_PAYABLE_HBAR, 10, 0.01, 1000, 'E2E_PAYABLE_HBAR'),
    auditor,
    trustee,
    minGoingConcernMicro: 1_000_000n, // MIN_GOING_CONCERN_MICRO in chapter/policy.ts
    keepHbar: env.E2E_KEEP_HBAR ? num(env.E2E_KEEP_HBAR, 15, 0.1, 10_000, 'E2E_KEEP_HBAR') : null,
    coSign: env.E2E_CO_SIGN === '1',
    fakeClaimHbar: num(env.E2E_FAKE_CLAIM_HBAR, 15, 0.01, 1000, 'E2E_FAKE_CLAIM_HBAR'),
    fakeClaimNote: env.E2E_FAKE_CLAIM_NOTE ?? 'Unpaid consulting for Haiku Desk launch, invoice FC-7 (net 30)',
    bidders,
    bids: [parseBid(env.E2E_BID_A, { share: 0.8, price: 1.5 }), parseBid(env.E2E_BID_B, { share: 0.6, price: 1.25 })],
    minBidMicro,
    fundUsdcMicro: fundUsdcMicro > minBidMicro ? fundUsdcMicro : minBidMicro,
    timeouts: parseTimeouts(env.E2E_TIMEOUTS),
  };
}
