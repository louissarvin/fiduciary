import { createHash } from 'node:crypto';
import { TINYBAR_PER_HBAR } from '../../lib/pricing.ts';

// Absolute-priority waterfall (research/19 section 6). Pure: no I/O, bigint only.

export type ClaimClass = 'CUSTOMER' | 'SUPPLIER' | 'SUBORDINATED';
export const CLASS_ORDER: readonly ClaimClass[] = ['CUSTOMER', 'SUPPLIER', 'SUBORDINATED'];
export type LineRole = 'FEE' | ClaimClass | 'OWNER';

export interface WaterfallClaim {
  id: string;
  account: string;
  cls: ClaimClass;
  allowedMicro: bigint;
}
export interface WaterfallInput {
  estate: { usdcMicro: bigint; tinybar: bigint };
  microUsdPerHbar: bigint;
  feeBps: bigint;
  feeCapMicro: bigint;
  trustee: string;
  owner: string;
  claims: WaterfallClaim[];
}
export interface Line {
  account: string;
  role: LineRole;
  claimId?: string;
  usdMicro: bigint;
  usdcMicro: bigint;
  tinybar: bigint;
}
export interface WaterfallResult {
  estateMicro: bigint;
  feeMicro: bigint;
  lines: Line[];
  hbarDustTinybar: bigint;
}

export const FEE_BPS = 500n;
export const FEE_CAP_MICRO = 100_000_000n;

const min = (...xs: bigint[]) => xs.reduce((a, b) => (a < b ? a : b));
const byId = (a: { id: string }, b: { id: string }) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);

/** Largest-remainder split of `amount` by weight; leftover units go to the largest remainders, ties by id. */
export function proRata(amount: bigint, items: { id: string; weight: bigint }[]): Map<string, bigint> {
  const total = items.reduce((s, i) => s + i.weight, 0n);
  const out = new Map<string, bigint>();
  if (total === 0n) {
    for (const i of items) out.set(i.id, 0n);
    return out;
  }
  const rows = items.map((i) => ({ id: i.id, share: (amount * i.weight) / total, rem: (amount * i.weight) % total }));
  let left = amount - rows.reduce((s, r) => s + r.share, 0n);
  rows.sort((a, b) => (a.rem === b.rem ? byId(a, b) : a.rem > b.rem ? -1 : 1));
  for (const r of rows) {
    const extra = left > 0n ? 1n : 0n;
    left -= extra;
    out.set(r.id, r.share + extra);
  }
  return out;
}

export function computeWaterfall(x: WaterfallInput): WaterfallResult {
  if (x.microUsdPerHbar <= 0n) throw new Error('bad HBAR price');
  if (x.estate.usdcMicro < 0n || x.estate.tinybar < 0n) throw new Error('negative estate');
  if (x.feeBps < 0n || x.feeBps > 10_000n || x.feeCapMicro < 0n) throw new Error('bad fee terms');
  const ids = new Set<string>();
  for (const c of x.claims) {
    if (c.allowedMicro < 0n) throw new Error(`negative claim ${c.id}`);
    if (ids.has(c.id)) throw new Error(`duplicate claim ${c.id}`);
    if (!CLASS_ORDER.includes(c.cls)) throw new Error(`bad class ${c.id}`);
    ids.add(c.id);
  }

  const estateMicro = x.estate.usdcMicro + (x.estate.tinybar * x.microUsdPerHbar) / TINYBAR_PER_HBAR;
  const feeMicro = min((estateMicro * x.feeBps) / 10_000n, x.feeCapMicro, estateMicro);

  const usd: Omit<Line, 'usdcMicro' | 'tinybar'>[] = [{ account: x.trustee, role: 'FEE', usdMicro: feeMicro }];
  let left = estateMicro - feeMicro;
  let firstShort: string | undefined;
  for (const cls of CLASS_ORDER) {
    const members = x.claims.filter((c) => c.cls === cls && c.allowedMicro > 0n).sort(byId);
    const owed = members.reduce((s, c) => s + c.allowedMicro, 0n);
    if (left < owed && firstShort === undefined) firstShort = members[0]!.id;
    const split =
      left >= owed
        ? new Map(members.map((c) => [c.id, c.allowedMicro]))
        : proRata(left, members.map((c) => ({ id: c.id, weight: c.allowedMicro })));
    for (const c of members) usd.push({ account: c.account, role: cls, claimId: c.id, usdMicro: split.get(c.id)! });
    left -= min(left, owed);
  }
  usd.push({ account: x.owner, role: 'OWNER', usdMicro: left });

  // USDC first in priority order, then HBAR at the same price.
  let usdcLeft = x.estate.usdcMicro;
  let tinyLeft = x.estate.tinybar;
  const lines: Line[] = usd.map((u) => {
    const fromUsdc = min(u.usdMicro, usdcLeft);
    usdcLeft -= fromUsdc;
    const tinybar = min(((u.usdMicro - fromUsdc) * TINYBAR_PER_HBAR) / x.microUsdPerHbar, tinyLeft);
    tinyLeft -= tinybar;
    return { ...u, usdcMicro: fromUsdc, tinybar };
  });
  // Conversion dust keeps payouts summing to the estate; absolute priority: it goes to the first short class (lowest id), the owner only when nobody is short.
  const sink = lines.find((l) => firstShort !== undefined && l.claimId === firstShort) ?? lines[lines.length - 1]!;
  sink.usdcMicro += usdcLeft;
  sink.tinybar += tinyLeft;
  return {
    estateMicro,
    feeMicro,
    lines: lines.filter((l) => l.usdMicro > 0n || l.usdcMicro > 0n || l.tinybar > 0n),
    hbarDustTinybar: tinyLeft
  };
}

/** Stable JSON of a result (bigints as strings) and its sha256; goes on the docket and in consent. */
export function serializeWaterfall(r: WaterfallResult) {
  const json = {
    estateMicro: r.estateMicro.toString(),
    feeMicro: r.feeMicro.toString(),
    hbarDustTinybar: r.hbarDustTinybar.toString(),
    lines: r.lines.map((l) => ({
      account: l.account,
      role: l.role,
      claimId: l.claimId ?? null,
      usdMicro: l.usdMicro.toString(),
      usdcMicro: l.usdcMicro.toString(),
      tinybar: l.tinybar.toString()
    }))
  };
  return { json, hash: createHash('sha256').update(JSON.stringify(json)).digest('hex') };
}
