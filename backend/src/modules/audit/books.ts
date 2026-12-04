import type { MirrorAccount, MirrorTx } from '../../lib/hedera/mirror.ts';
import { payerOf } from '../../lib/hedera/ids.ts';
import { hbarUsdMicro, tinybarToUsdMicro } from '../../lib/pricing.ts';
import { FEE_COLLECTOR } from '../../config/main-config.ts';
import { DUST_TINYBAR, FACILITATOR_NAMES, FIDUCIARY_OPERATORS, HBAR, RELAYS, USDC, isNeutral, isSystem } from './constants.ts';
import type { MirrorRun } from './mirrorRun.ts';

export type LegKind = 'X402_SALE' | 'X402_PURCHASE' | 'TRANSFER_IN' | 'TRANSFER_OUT' | 'COSIGNED_OUT' | 'CONTRACT_OUT' | 'FEE';

export type Leg = {
  ts: string;
  txId: string;
  nonce: number;
  txType: string;
  asset: string;
  amount: string; // signed base units
  dir: 'IN' | 'OUT';
  counterparties: string[];
  approvalDebit: boolean;
  txPayer: string;
  kind: LegKind;
  rail: string | null;
  usdMicro: string | null; // absolute value; null when the asset has no price
  member?: string; // consolidated books only: which member account the leg belongs to
};

export type AssetInfo = { symbol: string; decimals: number; treasury: string | null; fungible: boolean; priced: boolean };

type StakingTx = MirrorTx & { staking_reward_transfers?: { account: string; amount: number }[] };

/** Who bears the network fee. ETHEREUMTRANSACTION is paid by the relay but charged to the EVM sender. */
export function feeBearer(t: MirrorTx): string | null {
  if (t.nonce > 0) return null;
  const payer = payerOf(t.transaction_id);
  if (t.name !== 'ETHEREUMTRANSACTION' || t.transfers.some((x) => x.account === payer)) return payer;
  const debits = t.transfers.filter((x) => x.amount < 0 && !isSystem(x.account)).sort((a, b) => a.amount - b.amount);
  return debits[0]?.account ?? payer;
}

type Principal = Map<string, Map<string, { amount: bigint; approval: boolean }>>;

/** Net movement per asset per account with the fee and staking rewards removed, so only principal remains. */
export function principals(t: StakingTx): Principal {
  const out: Principal = new Map();
  const add = (asset: string, acct: string, amt: bigint, approval = false) => {
    const m = out.get(asset) ?? new Map();
    out.set(asset, m);
    const cur = m.get(acct) ?? { amount: 0n, approval: false };
    m.set(acct, { amount: cur.amount + amt, approval: cur.approval || approval });
  };
  for (const x of t.transfers ?? []) add(HBAR, x.account, BigInt(x.amount), !!x.is_approval);
  const bearer = feeBearer(t);
  if (bearer && t.charged_tx_fee) add(HBAR, bearer, BigInt(t.charged_tx_fee));
  for (const r of t.staking_reward_transfers ?? []) add(HBAR, r.account, -BigInt(r.amount));
  for (const x of t.token_transfers ?? []) add(x.token_id, x.account, BigInt(x.amount), !!x.is_approval);
  return out;
}

/** Leg class for one principal movement of `account`. Facilitators and relays never count as counterparties. */
export function classify(t: MirrorTx, account: string, dir: 'IN' | 'OUT', cps: string[], approvalDebit: boolean): { kind: LegKind; rail: string | null } {
  const payer = payerOf(t.transaction_id);
  const fac = FACILITATOR_NAMES[payer];
  const flow = t.nonce > 0 ? 'transferExecutor' : 'exact';
  if (dir === 'IN') {
    if (fac) return { kind: 'X402_SALE', rail: `${fac}:${flow}` };
    // Executor settlement by a non-facilitator: the buyer pre-approved the debit.
    if (t.nonce > 0 && approvalDebit && payer !== account) return { kind: 'X402_SALE', rail: `self-settled:${payer}:transferExecutor` };
    // Estate payouts and refunds executed by Fiduciary's trustee: a distribution, not funding or revenue.
    if (FIDUCIARY_OPERATORS.has(payer) && payer !== account) return { kind: 'TRANSFER_IN', rail: 'fiduciary:distribution' };
    if (cps.length && cps.every(isNeutral)) return { kind: 'TRANSFER_IN', rail: 'neutral' };
    if (approvalDebit && payer === account) return { kind: 'TRANSFER_IN', rail: 'allowance-pull' };
    if (t.name === 'CRYPTOCREATEACCOUNT') return { kind: 'TRANSFER_IN', rail: 'creation' };
    return { kind: 'TRANSFER_IN', rail: t.name === 'CRYPTOTRANSFER' && t.nonce === 0 ? null : `other:${t.name}` };
  }
  if (fac) return { kind: 'X402_PURCHASE', rail: `${fac}:${flow}` };
  if (approvalDebit && payer !== account) return { kind: 'TRANSFER_OUT', rail: `allowance:${payer}` };
  // Only possible if the payer and the auditee's key signed together: they share a controller.
  if (t.name === 'CRYPTOTRANSFER' && t.nonce === 0 && payer !== account && !RELAYS.has(payer)) return { kind: 'COSIGNED_OUT', rail: `cosigner:${payer}` };
  if (t.name === 'CRYPTOTRANSFER' && t.nonce === 0) return { kind: 'TRANSFER_OUT', rail: null };
  return { kind: 'CONTRACT_OUT', rail: t.name };
}

/** All legs of `account` in one mirror record, including its FEE leg (charged even when the tx failed). */
export function legsOf(t: StakingTx, account: string): Leg[] {
  const base = { ts: t.consensus_timestamp, txId: t.transaction_id, nonce: t.nonce, txType: t.name, txPayer: payerOf(t.transaction_id), usdMicro: null };
  const out: Leg[] = [];
  if (feeBearer(t) === account && t.charged_tx_fee > 0) {
    out.push({ ...base, asset: HBAR, amount: (-BigInt(t.charged_tx_fee)).toString(), dir: 'OUT', counterparties: [FEE_COLLECTOR], approvalDebit: false, kind: 'FEE', rail: null });
  }
  if (t.result !== 'SUCCESS') return out;
  for (const [asset, m] of principals(t)) {
    const mine = m.get(account);
    if (!mine || mine.amount === 0n) continue;
    const dir = mine.amount > 0n ? 'IN' : 'OUT';
    const opp = [...m].filter(([a, v]) => a !== account && !isSystem(a) && (dir === 'IN' ? v.amount < 0n : v.amount > 0n));
    const approvalDebit = dir === 'IN' ? opp.some(([, v]) => v.approval) : mine.approval;
    const cps = opp.map(([a]) => a);
    out.push({ ...base, asset, amount: mine.amount.toString(), dir, counterparties: cps, approvalDebit, ...classify(t, account, dir, cps, approvalDebit) });
  }
  for (const r of t.staking_reward_transfers ?? []) {
    if (r.account === account && r.amount > 0) {
      out.push({ ...base, asset: HBAR, amount: String(r.amount), dir: 'IN', counterparties: ['0.0.800'], approvalDebit: false, kind: 'TRANSFER_IN', rail: 'staking-reward' });
    }
  }
  return out;
}

export type TieOut = Record<string, { books: string; live: string; ok: boolean }>;

/** Opening balance 0 at creation plus every leg must equal the live balance, per fungible asset. */
export function tieOut(legs: Leg[], live: { hbar: bigint; tokens: Map<string, bigint> }, skip: Set<string> = new Set()): TieOut {
  const sums = new Map<string, bigint>([[HBAR, 0n]]);
  for (const l of legs) sums.set(l.asset, (sums.get(l.asset) ?? 0n) + BigInt(l.amount));
  for (const id of live.tokens.keys()) if (!sums.has(id)) sums.set(id, 0n);
  const out: TieOut = {};
  for (const [id, books] of sums) {
    if (skip.has(id)) continue;
    const l = id === HBAR ? live.hbar : (live.tokens.get(id) ?? 0n);
    out[id] = { books: books.toString(), live: l.toString(), ok: books === l };
  }
  return out;
}

export const isTied = (t: TieOut) => Object.values(t).every((x) => x.ok);

/** Exact `secs.nanos` comparison; floats lose the nanoseconds. */
export function tsLte(a: string, b: string) {
  const [as = '0', an = '0'] = a.split('.');
  const [bs = '0', bn = '0'] = b.split('.');
  const x = BigInt(as) * 1_000_000_000n + BigInt(an.padEnd(9, '0').slice(0, 9));
  const y = BigInt(bs) * 1_000_000_000n + BigInt(bn.padEnd(9, '0').slice(0, 9));
  return x <= y;
}

const abs = (a: string) => (a.startsWith('-') ? BigInt(a.slice(1)) : BigInt(a));

/** USD value of a leg in micro-USD: USDC is 1:1, HBAR at the audit's rate, other tokens unpriced. */
export function usdMicroOf(asset: string, amount: string, microUsdPerHbar: bigint): bigint | null {
  if (asset === USDC) return abs(amount);
  if (asset === HBAR) return tinybarToUsdMicro(abs(amount), microUsdPerHbar);
  return null;
}

export function priceLegs(legs: Leg[], microUsdPerHbar: bigint): Leg[] {
  return legs.map((l) => ({ ...l, usdMicro: usdMicroOf(l.asset, l.amount, microUsdPerHbar)?.toString() ?? null }));
}

const sumUsd = (legs: Leg[]) => legs.reduce((s, l) => s + BigInt(l.usdMicro ?? '0'), 0n);

export function totals(legs: Leg[]) {
  const sales = legs.filter((l) => l.kind === 'X402_SALE');
  const salesUnits: Record<string, string> = {};
  for (const l of sales) salesUnits[l.asset] = (BigInt(salesUnits[l.asset] ?? '0') + BigInt(l.amount)).toString();
  const fees = legs.filter((l) => l.kind === 'FEE');
  return {
    salesUsdMicro: sumUsd(sales).toString(),
    salesUnits,
    unpricedSales: sales.filter((l) => l.usdMicro === null).length,
    purchasesUsdMicro: sumUsd(legs.filter((l) => l.kind === 'X402_PURCHASE')).toString(),
    fees: { count: fees.length, tinybar: fees.reduce((s, l) => s - BigInt(l.amount), 0n).toString(), usdMicro: sumUsd(fees).toString() },
    otherInUsdMicro: sumUsd(legs.filter((l) => l.dir === 'IN' && l.kind !== 'X402_SALE')).toString(),
    otherOutUsdMicro: sumUsd(legs.filter((l) => l.dir === 'OUT' && !['X402_PURCHASE', 'FEE'].includes(l.kind))).toString(),
  };
}

export type Books = {
  schema: 'fiduciary.books/1';
  account: string;
  window: { from: string; to: string };
  accountInfo: { created: string; key: string | null; keyType: string | null; evm: string | null };
  assets: Record<string, AssetInfo>;
  rate: { microUsdPerHbar: string; source: string };
  legs: Leg[];
  totals: ReturnType<typeof totals>;
  tieOut: TieOut;
  tied: boolean;
  source: { txCount: number; rounds: number };
  members?: Member[]; // consolidated books only
};

export type Member = { account: string; created: string; key: string | null; tied: boolean; txCount: number };

/** Accounts audited as one entity: the members of consolidated books, else the single account. */
export const membersOf = (b: Pick<Books, 'account' | 'members'>) => new Set(b.members?.map((m) => m.account) ?? [b.account]);

/**
 * Books of several accounts as one entity (accounting consolidation). Legs whose every counterparty is a member
 * are intercompany and eliminated on both sides; fees stay, since they leave the entity. Each member must tie on its own.
 */
export function consolidate(parts: Books[]): Books {
  const primary = parts[0]!;
  const ids = new Set(parts.map((b) => b.account));
  const internal = (l: Leg) => l.kind !== 'FEE' && l.counterparties.length > 0 && l.counterparties.every((c) => ids.has(c));
  const legs = priceLegs(
    parts
      .flatMap((b) => b.legs.filter((l) => !internal(l)).map((l) => ({ ...l, member: b.account, counterparties: l.counterparties.filter((c) => !ids.has(c)) })))
      .sort((a, b) => (a.ts === b.ts ? a.nonce - b.nonce : tsLte(a.ts, b.ts) ? -1 : 1)),
    BigInt(primary.rate.microUsdPerHbar),
  );
  const tie: TieOut = {};
  for (const b of parts) for (const [asset, t] of Object.entries(b.tieOut)) tie[`${b.account}/${asset}`] = t;
  const froms = parts.map((b) => b.window.from).sort((a, b) => (tsLte(a, b) ? -1 : 1));
  const tos = parts.map((b) => b.window.to).sort((a, b) => (tsLte(a, b) ? -1 : 1));
  return {
    ...primary,
    window: { from: froms[0]!, to: tos[tos.length - 1]! },
    assets: Object.assign({}, ...parts.map((b) => b.assets)),
    legs,
    totals: totals(legs),
    tieOut: tie,
    tied: parts.every((b) => b.tied),
    source: { txCount: parts.reduce((n, b) => n + b.source.txCount, 0), rounds: Math.max(...parts.map((b) => b.source.rounds)) },
    members: parts.map((b) => ({ account: b.account, created: b.accountInfo.created, key: b.accountInfo.key, tied: b.tied, txCount: b.source.txCount })),
  };
}

export class AuditInputError extends Error {}

async function assetInfo(run: MirrorRun, id: string): Promise<AssetInfo> {
  if (id === HBAR) return { symbol: 'HBAR', decimals: 8, treasury: null, fungible: true, priced: true };
  const t = await run.get<{ symbol: string; decimals: string; treasury_account_id: string | null; type: string }>(`/api/v1/tokens/${id}`);
  return {
    symbol: t?.symbol ?? '?',
    decimals: Number(t?.decimals ?? 0),
    treasury: t?.treasury_account_id ?? null,
    fungible: t?.type !== 'NON_FUNGIBLE_UNIQUE',
    priced: id === USDC,
  };
}

const liveBalances = (a: MirrorAccount) => ({
  hbar: BigInt(a.balance.balance),
  tokens: new Map(a.balance.tokens.map((t) => [t.token_id, BigInt(t.balance)])),
});

/** The balance can lag the transaction list (seen live: ~30 s after a payment), so tie only what the balance has seen. */
export function tieOutAsOf(txs: MirrorTx[], account: string, acct: MirrorAccount, skip: Set<string> = new Set()) {
  const asOf = acct.balance.timestamp;
  const seen = asOf ? txs.filter((tx) => tsLte(tx.consensus_timestamp, asOf)) : txs;
  return tieOut(seen.flatMap((tx) => legsOf(tx, account)), liveBalances(acct), skip);
}

/**
 * Every transaction of the account since creation, classified and tied to the live balance.
 * A tx landing between the last page and the balance read breaks the tie, so fetch the delta and retry.
 */
export async function fetchBooks(run: MirrorRun, account: string, maxPages = 200): Promise<Books> {
  const first = await run.fresh<MirrorAccount>(`/api/v1/accounts/${account}?transactions=false`);
  if (!first) throw new AuditInputError(`account ${account} not found`);
  if (!first.created_timestamp) throw new AuditInputError(`account ${account} has no creation time (system account)`);
  const created = first.created_timestamp;
  const seen = new Set<string>();
  const txs: MirrorTx[] = [];
  let cursor = `gte:${created}`;
  let acct = first;
  let rounds = 0;
  let t: TieOut = {};
  const assets: Record<string, AssetInfo> = {};
  while (rounds++ < 3) {
    for await (const tx of run.pages<MirrorTx>(`/api/v1/transactions?account.id=${account}&timestamp=${cursor}&order=asc&limit=100`, 'transactions', maxPages)) {
      const key = `${tx.consensus_timestamp}#${tx.nonce}`;
      if (seen.has(key)) continue;
      seen.add(key);
      txs.push(tx);
    }
    const legs = txs.flatMap((tx) => legsOf(tx, account));
    acct = (await run.fresh<MirrorAccount>(`/api/v1/accounts/${account}?transactions=false`)) ?? acct;
    const ids = new Set([HBAR, ...legs.map((l) => l.asset), ...acct.balance.tokens.map((x) => x.token_id)]);
    for (const id of ids) assets[id] ??= await assetInfo(run, id);
    const nft = new Set(Object.entries(assets).filter(([, a]) => !a.fungible).map(([id]) => id));
    t = tieOutAsOf(txs, account, acct, nft);
    if (isTied(t)) break;
    if (txs.length) cursor = `gt:${txs[txs.length - 1]!.consensus_timestamp}`;
  }
  const rate = await hbarUsdMicro();
  const legs = priceLegs(txs.flatMap((tx) => legsOf(tx, account)), rate.microUsdPerHbar);
  return {
    schema: 'fiduciary.books/1',
    account,
    window: { from: created, to: txs[txs.length - 1]?.consensus_timestamp ?? created },
    accountInfo: { created, key: acct.key?.key ?? null, keyType: acct.key?._type ?? null, evm: acct.evm_address ?? null },
    assets,
    rate: { microUsdPerHbar: rate.microUsdPerHbar.toString(), source: rate.source },
    legs,
    totals: totals(legs),
    tieOut: t,
    tied: isTied(t),
    source: { txCount: txs.length, rounds },
  };
}

/** Inbound legs that represent real funding (not sales, not dust). */
export const isFunding = (l: Leg) =>
  l.dir === 'IN' && l.kind === 'TRANSFER_IN' && l.rail !== 'fiduciary:distribution' && !(l.asset === HBAR && abs(l.amount) < DUST_TINYBAR);
