import type { MirrorAccount, MirrorTx } from '../../lib/hedera/mirror.ts';
import { payerOf } from '../../lib/hedera/ids.ts';
import { prisma, Prisma } from '../../lib/prisma.ts';
import { env } from '../../config/main-config.ts';
import { HBAR, RELAYS, isFacilitator, isNeutral, isSystem } from './constants.ts';
import { isFunding, membersOf, principals, type Books } from './books.ts';
import { CORE_WEIGHT } from './scoring.ts';
import type { MirrorRun } from './mirrorRun.ts';

export type OriginInfo = {
  account: string;
  created: string | null;
  creator: string | null;
  autoCreated: boolean;
  createTx: string | null;
  funders: string[];
  key: string | null;
  evm: string | null;
};

/** Creator and creation funders from the create record and, for auto-creations, its tx-id bundle (pure). */
export function originFromRecords(id: string, create: MirrorTx, bundle: MirrorTx[]) {
  const parent = create.nonce > 0 ? (bundle.find((t) => t.nonce === 0) ?? create) : create;
  const funders = new Set<string>();
  for (const [, m] of principals(parent)) for (const [acct, v] of m) if (v.amount < 0n && acct !== id && !isSystem(acct)) funders.add(acct);
  const payer = payerOf(create.transaction_id);
  const creator = RELAYS.has(payer) || isFacilitator(payer) ? ([...funders][0] ?? payer) : payer;
  return { creator, autoCreated: create.nonce > 0, createTx: create.transaction_id, funders: [...funders] };
}

/** Creator and creation funders of an account. Immutable, so cached in Postgres forever. */
export async function origin(run: MirrorRun, id: string): Promise<OriginInfo> {
  const cached = await prisma.origin.findUnique({ where: { account: id } });
  if (cached) return cached.raw as unknown as OriginInfo;
  const a = await run.get<MirrorAccount>(`/api/v1/accounts/${id}?transactions=false`);
  const base = { account: id, created: a?.created_timestamp ?? null, key: a?.key?.key ?? null, evm: a?.evm_address ?? null };
  const none = { ...base, creator: null, autoCreated: false, createTx: null, funders: [] };
  if (!a?.created_timestamp) return none;
  // The create record sits at created_timestamp; the account.id filter does not return it for auto-created accounts.
  const recs = (await run.get<{ transactions: MirrorTx[] }>(`/api/v1/transactions?timestamp=${a.created_timestamp}`))?.transactions ?? [];
  const create = recs.find((t) => t.entity_id === id && t.name === 'CRYPTOCREATEACCOUNT');
  let info: OriginInfo = none;
  if (create) {
    // Auto-created by a transfer to its alias (portal faucet, hollow accounts): the funding parent shares the tx id at nonce 0.
    const bundle = create.nonce > 0 ? ((await run.get<{ transactions: MirrorTx[] }>(`/api/v1/transactions/${create.transaction_id}`))?.transactions ?? []) : [];
    info = { ...base, ...originFromRecords(id, create, bundle) };
  }
  // Only a found create record is a fact worth caching forever.
  if (create) {
    await prisma.origin
      .create({ data: { account: id, creator: info.creator, firstFunder: info.funders[0] ?? null, createdTs: a.created_timestamp, publicKey: info.key, raw: info as unknown as Prisma.InputJsonValue } })
      .catch((e: unknown) => {
        if (!(e instanceof Prisma.PrismaClientKnownRequestError && e.code === 'P2002')) throw e; // concurrent trace cached it first
      });
  }
  return info;
}

/** Who supplied the money an account later spent: credits between creation and `before`, largest first. */
export async function fundersBefore(run: MirrorRun, id: string, created: string, before: string, asset: string, maxPages = 3) {
  const q = `/api/v1/transactions?account.id=${id}&type=credit&result=success&timestamp=gte:${created}&timestamp=lt:${before}&order=asc&limit=100`;
  const by = new Map<string, { amount: bigint; ts: string }>();
  for await (const t of run.pages<MirrorTx>(q, 'transactions', maxPages)) {
    for (const [aid, m] of principals(t)) {
      if (aid !== asset && aid !== HBAR) continue;
      if (!((m.get(id)?.amount ?? 0n) > 0n)) continue;
      for (const [acct, v] of m) {
        if (v.amount >= 0n || acct === id || isSystem(acct)) continue;
        const cur = by.get(acct);
        by.set(acct, { amount: (cur?.amount ?? 0n) - v.amount, ts: cur?.ts ?? t.consensus_timestamp });
      }
    }
  }
  return [...by].sort((x, y) => (y[1].amount > x[1].amount ? 1 : -1)).map(([account, v]) => ({ account, ts: v.ts }));
}

// Only TRUSTEE creates accounts, and only as Chapter estates: a court-ordered distribution must not bridge the debtor to its creditors.
async function isEstate(run: MirrorRun, id: string) {
  return (await origin(run, id)).creator === env.TRUSTEE_ACCOUNT_ID;
}

export type TraceHit ={ related: boolean; hop: number | null; reason: string | null; path: string[]; nodes: number; neutralStops: string[] };

/** Walk creators and funders of `start` up to `maxHops`, stopping at neutral roots, until a core member appears. */
export async function trace(run: MirrorRun, start: string, asset: string, firstPayTs: string, core: Map<string, string>, maxHops = 3, fanOut = 4): Promise<TraceHit> {
  type Node = { id: string; before: string; path: string[] };
  let frontier: Node[] = [{ id: start, before: firstPayTs, path: [start] }];
  const seen = new Set([start]);
  const neutralStops = new Set<string>();
  let nodes = 0;
  for (let hop = 1; hop <= maxHops && frontier.length; hop++) {
    const expanded = await Promise.all(
      frontier.map(async (n) => {
        nodes++;
        const o = await origin(run, n.id);
        const f = o.created ? await fundersBefore(run, n.id, o.created, n.before, asset) : [];
        const parents: { id: string; ts: string }[] = [];
        if (o.creator) parents.push({ id: o.creator, ts: o.created! });
        for (const x of o.funders) parents.push({ id: x, ts: o.created! });
        for (const x of f.slice(0, fanOut)) parents.push({ id: x.account, ts: x.ts });
        return { n, parents };
      }),
    );
    const next: Node[] = [];
    for (const { n, parents } of expanded) {
      for (const p of parents) {
        if (p.id === n.id) continue;
        if (core.has(p.id)) return { related: true, hop, reason: core.get(p.id)!, path: [...n.path, p.id], nodes, neutralStops: [...neutralStops] };
        if (isNeutral(p.id) || (await isEstate(run, p.id))) {
          neutralStops.add(p.id);
          continue;
        }
        if (seen.has(p.id)) continue;
        seen.add(p.id);
        next.push({ id: p.id, before: p.ts, path: [...n.path, p.id] });
      }
    }
    frontier = next.slice(0, fanOut * 2);
  }
  return { related: false, hop: null, reason: null, path: [], nodes, neutralStops: [...neutralStops] };
}

export type Core = { core: Map<string, string>; suppliers: Set<string>; origin: OriginInfo; members: Set<string>; created: string[] };

/**
 * Accounts on the auditee's side before looking at any payer; keeps the strongest reason per account.
 * Consolidated books seed every member as AUDITEE (operators are otherwise neutral) and drop estates (same key,
 * funded by the trustee): they hold the debtor's money in trust, so they must not bridge creditors to us.
 */
export async function relatedCore(run: MirrorRun, books: Books, ledgerInternal: Iterable<string> = []): Promise<Core> {
  const members = membersOf(books);
  const group = members.size > 1;
  const core = new Map<string, string>([...members].map((m) => [m, 'AUDITEE']));
  const put = (id: string | null | undefined, why: string) => {
    if (id && !isNeutral(id) && (CORE_WEIGHT[why] ?? 0) > (CORE_WEIGHT[core.get(id) ?? ''] ?? -1)) core.set(id, why);
  };
  const keys = group ? [...new Set(books.members!.map((m) => m.key).filter((k): k is string => !!k))] : books.accountInfo.key ? [books.accountInfo.key] : [];
  for (const key of keys) {
    const same = await run.get<{ accounts: { account: string }[] }>(`/api/v1/accounts?account.publickey=${key}&balance=false&limit=100`);
    for (const x of same?.accounts ?? []) put(x.account, 'SAME_KEY');
  }
  const o = await origin(run, books.account);
  const origins = group ? await Promise.all([...members].map((m) => (m === books.account ? o : origin(run, m)))) : [o];
  for (const x of origins) {
    put(x.creator, 'AUDITEE_CREATOR');
    for (const f of x.funders) put(f, 'AUDITEE_FUNDER');
  }
  for (const l of books.legs) {
    if (isFunding(l)) l.counterparties.forEach((c) => put(c, 'AUDITEE_FUNDER'));
    if (l.kind === 'COSIGNED_OUT') put(l.txPayer, 'COSIGNER');
    if (l.dir === 'OUT' && ['TRANSFER_OUT', 'COSIGNED_OUT', 'CONTRACT_OUT'].includes(l.kind)) l.counterparties.forEach((c) => put(c, 'PAID_BY_AUDITEE'));
  }
  for (const p of ledgerInternal) put(p, 'LEDGER_INTERNAL');
  if (group) for (const id of [...core.keys()]) if (!members.has(id) && (await isEstate(run, id))) core.delete(id);
  const suppliers = new Set(books.legs.filter((l) => l.kind === 'X402_PURCHASE').flatMap((l) => l.counterparties));
  const created = group ? books.members!.map((m) => m.created) : o.created ? [o.created] : [];
  return { core, suppliers, origin: o, members, created };
}
