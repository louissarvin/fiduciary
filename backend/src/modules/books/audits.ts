import { z } from 'zod';
import { env } from '../../config/main-config.ts';
import { prisma } from '../../lib/prisma.ts';
import { AUDITOR, TRUSTEE } from '../../lib/hedera/operators.ts';
import { hashscanAccount, hashscanTopicMessage, hashscanTx, toMirrorTxId } from '../../lib/hedera/ids.ts';
import { SELF_PREFIX } from '../audit/constants.ts';

const Ids = z
  .string()
  .optional()
  .transform((s) => (s ?? '').split(',').map((x) => x.trim()).filter(Boolean))
  .pipe(z.array(z.string().regex(/^0\.0\.\d{1,10}$/)).max(200));

/** Seeds of "our own demo agents": DEMO_ACCOUNTS plus the Haiku Desk and its owner. Invalid lists fail loudly at import. */
export const DEMO_SEEDS: readonly string[] = [
  ...new Set([...Ids.parse(env.DEMO_ACCOUNTS), ...[env.HAIKU_DESK_ACCOUNT_ID, env.HAIKU_OWNER_ACCOUNT_ID].filter((x): x is string => !!x)]),
];

const OPERATOR_REASON = 'fiduciary operator';

type OriginRow = { account: string; creator: string | null; firstFunder: string | null };
type ChildrenOf = (frontier: string[]) => Promise<OriginRow[]>;

// Per hop; a demo fleet is a handful of accounts, so this only bounds abuse of the Origin cache.
export const DEMO_HOP_CAP = 500;

/**
 * Accounts related to us: our operators, the seeds, and anything the seeds created or first funded (up to 3 hops,
 * from the audit engine's Origin cache). Operators are members but never roots: they pay everyone.
 */
export async function demoClosure(seeds: readonly string[], operators: readonly string[], childrenOf: ChildrenOf, hops = 3): Promise<Map<string, string>> {
  const why = new Map<string, string>(operators.map((a) => [a, OPERATOR_REASON]));
  for (const s of seeds) why.set(s, 'demo seed');
  let frontier = new Set(seeds);
  for (let h = 0; h < hops && frontier.size; h++) {
    const next = new Set<string>();
    for (const o of await childrenOf([...frontier])) {
      if (why.has(o.account)) continue;
      const root = [o.creator, o.firstFunder].find((x): x is string => !!x && frontier.has(x));
      if (!root) continue;
      why.set(o.account, `created or first funded by ${root}`);
      next.add(o.account);
    }
    frontier = next;
  }
  return why;
}

const originChildren: ChildrenOf = (frontier) =>
  prisma.origin.findMany({
    where: { OR: [{ creator: { in: frontier } }, { firstFunder: { in: frontier } }] },
    select: { account: true, creator: true, firstFunder: true },
    orderBy: { account: 'asc' },
    take: DEMO_HOP_CAP,
  });

export const demoAccounts = () => demoClosure(DEMO_SEEDS, [AUDITOR.id, TRUSTEE.id], originChildren);

export const AUDIT_LIST_CAP = 50;

export type Relation = 'external' | 'demo' | 'self';

/** Operators are 'self'; the rest of the demo closure is 'demo'. */
export const relationOf = (account: string, demo: Map<string, string>): Relation =>
  demo.get(account) === OPERATOR_REASON ? 'self' : demo.has(account) ? 'demo' : 'external';

/** A trustee fee paid out of an estate is the debtor's money, so it takes the debtor's relation, never 'external' on its own. */
export function counterpartyView(rows: { account: string; n: number; usd: string }[], demo: Map<string, string>, estateDebtor: Map<string, string> = new Map()) {
  return rows.map((r) => {
    const debtor = estateDebtor.get(r.account);
    return {
      account: r.account,
      relation: relationOf(debtor ?? r.account, demo),
      revenueUsdMicro: BigInt(r.usd).toString(),
      entries: r.n,
      ...(debtor ? { via: 'estate' as const, debtor } : {}),
    };
  });
}

type Row = { id: string; account: string; payer: string; feeTxId: string; status: string; opinion: string | null; opinionSeq: number | null; opinionTxId: string | null; createdAt: Date; finishedAt: Date | null };

export function auditListItem(a: Row, demo: Map<string, string>) {
  const topic = env.HCS_OPINIONS_TOPIC_ID;
  const fee = toMirrorTxId(a.feeTxId);
  const reason = demo.get(a.account) ? `auditee ${a.account}: ${demo.get(a.account)}` : demo.get(a.payer) ? `payer ${a.payer}: ${demo.get(a.payer)}` : null;
  return {
    auditId: a.id,
    account: a.account,
    payer: a.payer,
    status: a.status,
    opinion: a.opinion,
    date: (a.finishedAt ?? a.createdAt).toISOString(),
    relation: reason ? ('DEMO' as const) : ('EXTERNAL' as const),
    relationReason: reason,
    links: {
      audit: `${env.PUBLIC_URL.replace(/\/$/, '')}/audit/${a.id}`,
      account: hashscanAccount(a.account),
      feeTx: fee ? hashscanTx(fee) : null,
      opinionMessage: topic && a.opinionSeq !== null ? hashscanTopicMessage(topic, a.opinionTxId) : null,
    },
  };
}

/** Paid audits newest first, split into external customers and our own demo agents. Self-audits are listed elsewhere. */
export async function auditLists(cap = AUDIT_LIST_CAP, demo?: Map<string, string>) {
  demo ??= await demoAccounts();
  const ids = [...demo.keys()];
  const paid = { status: { in: ['done', 'untied'] }, NOT: { feeTxId: { startsWith: SELF_PREFIX } } };
  const externalWhere = { ...paid, account: { notIn: ids }, payer: { notIn: ids } };
  const demoWhere = { ...paid, OR: [{ account: { in: ids } }, { payer: { in: ids } }] };
  const select = { id: true, account: true, payer: true, feeTxId: true, status: true, opinion: true, opinionSeq: true, opinionTxId: true, createdAt: true, finishedAt: true };
  const [external, demoRows, externalCount, externalPublished, demoCount] = await Promise.all([
    prisma.audit.findMany({ where: externalWhere, orderBy: { createdAt: 'desc' }, take: cap, select }),
    prisma.audit.findMany({ where: demoWhere, orderBy: { createdAt: 'desc' }, take: cap, select }),
    prisma.audit.count({ where: externalWhere }),
    prisma.audit.count({ where: { ...externalWhere, status: 'done' } }),
    prisma.audit.count({ where: demoWhere }),
  ]);
  return {
    externalPublished,
    demoAccounts: ids.length,
    external: { total: externalCount, items: external.map((a) => auditListItem(a, demo)) },
    demo: { total: demoCount, items: demoRows.map((a) => auditListItem(a, demo)) },
  };
}
