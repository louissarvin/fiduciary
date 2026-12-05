// Chain-specific pieces of the e2e runner (Sepolia or Hedera CCA); pure apart from the injected mirror getter.
import { ccaConfig, HEDERA_TESTNET_USDC, HEDERA_TESTNET_USDC_ID } from '../../src/modules/settlement/cca-chain.ts';
import { microToUsdc, usdcToMicro } from './math.ts';

export type ChainName = 'sepolia' | 'hedera';
export const CHAINS: readonly ChainName[] = ['sepolia', 'hedera'];
export const CHAIN_IDS: Record<ChainName, number> = { sepolia: 11155111, hedera: 296 };
export const HEDERA_USDC = { id: HEDERA_TESTNET_USDC_ID, evm: HEDERA_TESTNET_USDC };

export function parseChain(s: string | undefined): ChainName {
  const c = s ?? 'sepolia';
  if (!(CHAINS as readonly string[]).includes(c)) throw new Error(`--chain must be sepolia or hedera, not "${c}"`);
  return c as ChainName;
}

const LABELS: Record<string, string> = {
  HAIKU_OWNER: 'demo agent owner',
  HAIKU_DESK: 'base demo desk',
  AUDITOR: "Fiduciary's own auditor account",
  TRUSTEE: 'Fiduciary settlement operator',
};
export const roleLabel = (role: string) => `${role} (${LABELS[role] ?? 'bidder'})`;

export const defaultBidders = (chain: ChainName): [string, string] => (chain === 'hedera' ? ['HAIKU_OWNER', 'AUDITOR'] : ['HAIKU_DESK', 'HAIKU_OWNER']);

// Native gas each bidder needs for approve, Permit2 approve and submitBid; a Hedera bid cost ~2.2 HBAR in cca-hedera-usdc-proof.
const GAS_MIN: Record<ChainName, { amount: number; unit: string }> = { sepolia: { amount: 0.001, unit: 'ETH' }, hedera: { amount: 5, unit: 'HBAR' } };

export type BidderRow = { role: string; address?: string; account?: string | null; eth?: string; hbar?: string; usdc?: string; associated?: boolean; error?: string };

/** Why this bidder cannot bid `needMicro` USDC on `chain`, or null. */
export function fundingProblem(row: BidderRow | undefined, role: string, chain: ChainName, needMicro: bigint): string | null {
  if (!row) return `${role}: no status from bidder-status.ts`;
  if (row.error) return `${role}: ${row.error}`;
  if (chain === 'hedera') {
    if (!row.account) return `${role} ${row.address ?? '?'} has no Hedera account`;
    if (!row.associated) return `${role} ${row.account} is not associated with USDC ${HEDERA_USDC.id}`;
  }
  let held = 0n;
  try {
    held = usdcToMicro(Number(row.usdc ?? 'NaN').toFixed(6));
  } catch {
    return `${role} holds ${row.usdc ?? '?'} USDC, needs ${microToUsdc(needMicro)}`;
  }
  if (held < needMicro) return `${role} holds ${row.usdc} USDC, needs ${microToUsdc(needMicro)}`;
  const gas = GAS_MIN[chain];
  const native = chain === 'hedera' ? row.hbar : row.eth;
  if (!(Number(native) >= gas.amount)) return `${role} holds ${native ?? '?'} ${gas.unit}, needs ${gas.amount} for gas`;
  return null;
}

/** Manual funding steps for the bidders that are short; never automated (Circle has a reCAPTCHA). */
export function faucetSteps(chain: ChainName, rows: BidderRow[]): string {
  const out: string[] = [];
  for (const r of rows) {
    const who = roleLabel(r.role);
    if (chain === 'hedera') {
      if (!r.account) {
        out.push(`${who} ${r.address ?? '?'}: no Hedera account; fund the EVM address with HBAR at https://portal.hedera.com/faucet first`);
        continue;
      }
      if (!r.associated) {
        out.push(
          `${who} ${r.account}: associate USDC first with a TokenAssociateTransaction for token ${HEDERA_USDC.id} signed by this account's key.`,
          `  The faucet says "Tokens sent" even when nothing can arrive; unlimited auto-association did not help (FEEDBACK.md F3).`,
        );
      }
      out.push(
        `${who} ${r.account}: https://faucet.circle.com -> asset USDC, network Hedera Testnet, Send to ${r.account}, complete the reCAPTCHA, click "Send 20 USDC".`,
        `  One request per address per network every 2 hours. Check arrival: https://hashscan.io/testnet/account/${r.account}`,
        `  Gas: at least ${GAS_MIN.hedera.amount} HBAR (holds ${r.hbar ?? '?'}); top up at https://portal.hedera.com/faucet`,
      );
    } else {
      out.push(
        `${who} ${r.address ?? '?'}: https://faucet.circle.com -> asset USDC, network Ethereum Sepolia, Send to ${r.address ?? '?'}, complete the reCAPTCHA, click "Send 20 USDC".`,
        `  One request per address per network every 2 hours. Gas: at least ${GAS_MIN.sepolia.amount} Sepolia ETH (holds ${r.eth ?? '?'}) from any Sepolia faucet.`,
      );
    }
  }
  return out.join('\n');
}

type MirrorGet = <T>(path: string) => Promise<T | null>;

/** Hedera account, HBAR and USDC association/balance of an EVM address, from the mirror. */
export async function hederaHolding(get: MirrorGet, evm: string) {
  const acct = await get<{ account: string; balance?: { balance: number } }>(`/api/v1/accounts/${evm.toLowerCase()}`);
  if (!acct?.account) return { account: null, hbar: '0', usdc: '0', associated: false };
  const rel = await get<{ tokens: { token_id: string; balance: number }[] }>(`/api/v1/accounts/${acct.account}/tokens?token.id=${HEDERA_USDC.id}`);
  const tok = rel?.tokens.find((t) => t.token_id === HEDERA_USDC.id);
  return {
    account: acct.account,
    hbar: ((acct.balance?.balance ?? 0) / 1e8).toFixed(4),
    usdc: microToUsdc(BigInt(tok?.balance ?? 0)),
    associated: !!tok,
  };
}

export type AuctionChain = { chainId?: number; currency?: { address: string; symbol?: string | null } | null };

/** Why the running backend's auction is not on the chain this run expects, or null. */
export function auctionChainProblem(v: AuctionChain, chain: ChainName): string | null {
  if (v.chainId === undefined) return 'auction route has no chainId; cannot confirm the backend chain';
  if (v.chainId !== CHAIN_IDS[chain]) {
    const actual = Object.entries(CHAIN_IDS).find(([, id]) => id === v.chainId)?.[0] ?? `chain ${v.chainId}`;
    return `the running backend created this auction on ${actual}, but this run is --chain ${chain}; rerun with --chain ${actual}`;
  }
  if (chain === 'hedera' && v.currency?.address?.toLowerCase() !== HEDERA_USDC.evm) {
    return `Hedera auction currency is ${v.currency?.address ?? 'unknown'}, not USDC ${HEDERA_USDC.id} (${HEDERA_USDC.evm}); this runner only bids real testnet USDC`;
  }
  return null;
}

export const CCA_ENV_KEYS = [
  'CCA_CHAIN',
  'CCA_DURATION_MINUTES',
  'CCA_MIN_BID_MICRO',
  'CCA_VALIDATION_HOOK',
  'CCA_HEDERA_CURRENCY',
  'CCA_HEDERA_CURRENCY_KIND',
  'CCA_HEDERA_GAS_BUDGET_HBAR',
  'CCA_HEDERA_VALIDATION_HOOK',
] as const;

/** One non-secret KEY=value line from env file text. */
export const envValue = (text: string, key: string) => text.match(new RegExp(`^${key}=(.*)$`, 'm'))?.[1]?.trim().replace(/^(['"])(.*)\1$/, '$2');

/** Fallback for backends whose /health/ready lacks `auction`: backend/.env through ccaConfig; a shell CCA_* override would beat it. */
export function backendEnvChain(envText: string | null, chain: ChainName): { line: string; problem: string | null } {
  if (envText === null) return { line: 'backend .env not found', problem: 'backend .env not found; cannot tell which chain the backend auctions on' };
  const src = Object.fromEntries(CCA_ENV_KEYS.map((k) => [k, envValue(envText, k)]));
  const cfg = ccaConfig(src);
  const configured = parseChainSafe(src.CCA_CHAIN);
  const line = `backend .env CCA_CHAIN=${src.CCA_CHAIN || '(unset: sepolia)'}${configured === 'hedera' ? `, currency ${src.CCA_HEDERA_CURRENCY ?? '(unset)'} ${src.CCA_HEDERA_CURRENCY_KIND ?? ''}`.trimEnd() : ''}`;
  if (configured !== chain) {
    return { line, problem: `backend .env auctions on ${configured ?? src.CCA_CHAIN}, this run is --chain ${chain}: set CCA_CHAIN=${chain}${chain === 'hedera' ? ` CCA_HEDERA_CURRENCY=${HEDERA_USDC.evm} CCA_HEDERA_CURRENCY_KIND=usd-stable` : ''} in backend/.env and restart the backend, or rerun with --chain ${configured ?? 'sepolia'}` };
  }
  if (!cfg.ok) return { line, problem: `backend .env cannot create an auction: ${cfg.reason}` };
  if (chain === 'hedera' && cfg.currency?.address.toLowerCase() !== HEDERA_USDC.evm) {
    return { line, problem: `backend .env CCA_HEDERA_CURRENCY is ${cfg.currency?.address}, not USDC ${HEDERA_USDC.evm}; this runner only bids real testnet USDC` };
  }
  return { line, problem: null };
}

/** `auction` from GET /health/ready (src/modules/ops/routes.ts auctionConfigView): the running backend's ccaConfig. */
export type ReadyAuction = { ok: true; chain: string; chainId: number; currency: { address: string; kind: string } } | { ok: false; reason: string };

/** The running backend's auction config checked against --chain; preferred over backendEnvChain when present. */
export function readinessChain(a: ReadyAuction, chain: ChainName): { line: string; problem: string | null } {
  if (!a.ok) return { line: 'running backend auction config: invalid', problem: `running backend cannot create an auction: ${a.reason}` };
  const line = `running backend auctions on ${a.chain} (chainId ${a.chainId}), currency ${a.currency.address} ${a.currency.kind}`;
  if (a.chain !== chain || a.chainId !== CHAIN_IDS[chain]) {
    return { line, problem: `running backend auctions on ${a.chain}, this run is --chain ${chain}: restart the backend with CCA_CHAIN=${chain}${chain === 'hedera' ? ` CCA_HEDERA_CURRENCY=${HEDERA_USDC.evm} CCA_HEDERA_CURRENCY_KIND=usd-stable` : ''}, or rerun with --chain ${a.chain}` };
  }
  if (chain === 'hedera' && a.currency.address.toLowerCase() !== HEDERA_USDC.evm) {
    return { line, problem: `running backend Hedera currency is ${a.currency.address}, not USDC ${HEDERA_USDC.evm}; this runner only bids real testnet USDC` };
  }
  return { line, problem: null };
}

function parseChainSafe(s: string | undefined): ChainName | null {
  try {
    return parseChain(s || undefined);
  } catch {
    return null;
  }
}

export const hashscanContract = (a: string) => `https://hashscan.io/testnet/contract/${a}`;
export const hashscanAt = (consensusTimestamp: string) => `https://hashscan.io/testnet/transaction/${consensusTimestamp}`;
