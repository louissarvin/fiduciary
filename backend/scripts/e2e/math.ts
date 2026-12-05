// Pure helpers for the e2e orchestrator; no I/O so they are table-tested.

/** "0.0.x@s.n" or "0.0.x-s-n" to the mirror/HashScan form. */
export const mirrorTxId = (id: string) => (id.includes('@') ? id.replace('@', '-').replace(/\.(\d+)$/, '-$1') : id);
export const hashscanTx = (id: string) => `https://hashscan.io/testnet/transaction/${mirrorTxId(id)}`;
export const hashscanAccount = (id: string) => `https://hashscan.io/testnet/account/${id}`;
export const hashscanMessage = (topic: string, seq: number) => `https://hashscan.io/testnet/topic/${topic}/message/${seq}`;
export const etherscanTx = (hash: string) => `https://sepolia.etherscan.io/tx/${hash}`;

const toBig = (v: unknown) => {
  try {
    return typeof v === 'string' || typeof v === 'number' || typeof v === 'bigint' ? BigInt(v) : 0n;
  } catch {
    return 0n;
  }
};

export const fmtUsd = (micro: bigint) => `${micro < 0n ? '-' : ''}$${(micro < 0n ? -micro : micro) / 1_000_000n}.${(((micro < 0n ? -micro : micro) % 1_000_000n) / 10_000n).toString().padStart(2, '0')}`;
export const fmtHbar = (tinybar: bigint | string) => `${(Number(tinybar) / 1e8).toFixed(4)} HBAR`;

export type AuditView = {
  status?: string;
  figures?: Record<string, unknown> | null;
  payers?: { account?: unknown; class?: unknown; usdMicro?: unknown; payments?: unknown }[] | null;
};

/**
 * Going-concern value the Chapter decision will compute from this audit: arm's-length revenue minus costs,
 * excluding Fiduciary's own operators. Mirrors independentRevenue() in src/modules/chapter/decision.ts.
 */
export function goingConcern(a: AuditView, exclude: Set<string>) {
  const f = a.figures ?? {};
  let armsLength = 0n;
  let payers = 0;
  if (Array.isArray(a.payers)) {
    for (const p of a.payers) {
      if (typeof p?.account !== 'string' || exclude.has(p.account) || p.class !== 'ARMS_LENGTH') continue;
      payers++;
      armsLength += toBig(p.usdMicro);
    }
  } else {
    armsLength = toBig(f.armsLengthRevenueUsdMicro);
    payers = typeof f.independentPayers === 'number' ? f.independentPayers : 0;
  }
  const costs = toBig(f.costsUsdMicro);
  const gc = payers > 0 && armsLength > costs ? armsLength - costs : 0n;
  return { armsLengthMicro: armsLength, costsMicro: costs, independentPayers: payers, goingConcernMicro: gc };
}

const USDC = /^\d{1,12}(\.\d{1,6})?$/;
export function usdcToMicro(s: string) {
  if (!USDC.test(s)) throw new Error(`bad USDC amount "${s}"`);
  const [w = '0', f = ''] = s.split('.');
  return BigInt(w) * 1_000_000n + BigInt(f.padEnd(6, '0'));
}
export const microToUsdc = (m: bigint) => `${m / 1_000_000n}.${(m % 1_000_000n).toString().padStart(6, '0')}`;

const ceilTo = (v: bigint, step: bigint) => ((v + step - 1n) / step) * step;
const TICK_MICRO = 100n; // 0.0001 USDC per share (cca-params TICK)
const CENT_MICRO = 10_000n;

export type BidSpec = { share: number; price: number };

/**
 * Bid from the on-chain floor: amount = share x total floor (supply x floor per share), at least minAmount (MinBidHook),
 * max price = price x floor per share. Two bids whose shares sum above 1 clear the required raise.
 */
export function bidSize(floorPerShare: string, supply: number, spec: BidSpec, minAmountMicro = 0n) {
  if (!(spec.share > 0 && spec.share <= 10 && spec.price > 1 && spec.price <= 10)) throw new Error(`bad bid spec ${JSON.stringify(spec)}`);
  const per = usdcToMicro(floorPerShare);
  if (per <= 0n) throw new Error('floor must be positive');
  const scale = (v: bigint, x: number) => (v * BigInt(Math.round(x * 10_000))) / 10_000n;
  const scaled = ceilTo(scale(per * BigInt(supply), spec.share), CENT_MICRO);
  const amount = scaled > minAmountMicro ? scaled : minAmountMicro;
  const max = ceilTo(scale(per, spec.price), TICK_MICRO);
  return { amountUsdc: microToUsdc(amount), maxPerShareUsdc: microToUsdc(max > per ? max : per + TICK_MICRO) };
}

export type MirrorTx = { transaction_id: string; result?: string; name?: string; transfers?: { account: string; amount: number }[] };

/** Successful transfers where buyer paid desk: one per haiku sale. */
export const salesTo = (txs: MirrorTx[], buyer: string, desk: string) =>
  txs.filter((t) => (t.result ?? 'SUCCESS') === 'SUCCESS' && t.transfers?.some((x) => x.account === desk && x.amount > 0) && t.transfers.some((x) => x.account === buyer && x.amount < 0)).length;

/** Last top-level JSON object in a script's stdout (scripts print logs first, the result last). */
export function lastJson<T = Record<string, unknown>>(stdout: string): T | null {
  for (let i = stdout.lastIndexOf('{'); i >= 0; i = stdout.lastIndexOf('{', i - 1)) {
    const start = i === 0 || stdout[i - 1] === '\n' || stdout[i - 1] === ' ';
    if (!start) continue;
    try {
      return JSON.parse(stdout.slice(i).trim()) as T;
    } catch {
      // not the start of the final object
    }
    if (i === 0) break;
  }
  return null;
}

export const tunnelUrl = (log: string) => log.match(/https:\/\/[a-z0-9-]+\.trycloudflare\.com/)?.[0] ?? null;

/** "fundBuyers=180,demand=60" (minutes) to a map. */
export function parseTimeouts(s: string | undefined) {
  const out: Record<string, number> = {};
  for (const part of (s ?? '').split(',').filter(Boolean)) {
    const [k, v] = part.split('=');
    const n = Number(v);
    if (!k || !(n > 0 && n <= 24 * 60)) throw new Error(`bad E2E_TIMEOUTS entry "${part}"`);
    out[k.trim()] = n * 60_000;
  }
  return out;
}

export const parseBid = (s: string | undefined, fallback: BidSpec): BidSpec => {
  if (!s) return fallback;
  const [share, price] = s.split(',').map(Number);
  return { share: share!, price: price! };
};

/** Proxy guard: decoded, slash-collapsed, lowercased path under /admin; undecodable paths are blocked too. */
export function blockedPath(p: string) {
  let d: string;
  try {
    d = decodeURIComponent(p);
  } catch {
    return true;
  }
  return d.replace(/\/+/g, '/').toLowerCase().startsWith('/admin');
}
