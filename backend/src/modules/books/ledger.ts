import { env } from '../../config/main-config.ts';
import { prisma } from '../../lib/prisma.ts';
import { AUDITOR } from '../../lib/hedera/operators.ts';
import { publish } from '../../lib/hedera/hcs.ts';
import { auditTrail, trail } from '../../lib/hedera/auditTrail.ts';
import { hbarUsdMicro, tinybarToUsdMicro } from '../../lib/pricing.ts';

export type EntryType = 'REVENUE' | 'COST' | 'EQUITY_IN';
export type EntryCategory =
  | 'AUDIT' | 'PREMORTEM' | 'ENROLLMENT' | 'CLAIM' | 'TRUSTEE_FEE'
  | 'TEST_BUY' | 'INFERENCE' | 'NETWORK_FEE' | 'FLOAT' | 'OWNER_FUNDING' | 'TEST_AUCTION';

/**
 * Books one entry of Fiduciary's own P&L: DB row, then a `fiduciary.ledger/1` message on LEDGER.
 * Idempotent on txId. HCS failure leaves the row with hcsSeq null for the books worker to retry.
 */
export async function bookEntry(e: {
  type: EntryType;
  category: EntryCategory;
  amountAtomic: string;
  asset: 'USDC' | 'HBAR';
  counterparty?: string;
  txId?: string;
  note?: string;
}) {
  if (e.txId) {
    const existing = await prisma.ledgerEntry.findUnique({ where: { txId: e.txId } });
    if (existing) return existing;
  }
  const usdMicro =
    e.asset === 'USDC' ? BigInt(e.amountAtomic) : tinybarToUsdMicro(BigInt(e.amountAtomic), (await hbarUsdMicro()).microUsdPerHbar);
  const row = await prisma.ledgerEntry.create({
    data: { ...e, usdMicro: usdMicro.toString(), note: e.note?.slice(0, 200) },
  });
  await publishEntry(row.id).catch((err: unknown) => auditTrail.log.warn({ err: String(err).slice(0, 300), id: row.id }, 'ledger publish failed; books worker retries'));
  return row;
}

export async function publishEntry(id: string) {
  if (!env.HCS_LEDGER_TOPIC_ID) return;
  const r = await prisma.ledgerEntry.findUniqueOrThrow({ where: { id } });
  const { seq, txId } = await publish(AUDITOR, env.HCS_LEDGER_TOPIC_ID, {
    v: 1,
    schema: 'fiduciary.ledger/1',
    type: r.type,
    category: r.category,
    amount: r.amountAtomic,
    asset: r.asset,
    usdMicro: r.usdMicro,
    counterparty: r.counterparty,
    txId: r.txId,
    ts: r.createdAt.toISOString(),
  });
  await prisma.ledgerEntry.update({ where: { id }, data: { hcsSeq: seq } });
  // AUDIT_TRAIL: record our own on-chain action; fire-and-forget, never blocks or fails this path.
  trail({ actor: 'AUDITOR', action: 'LEDGER_ENTRY', ref: id, txIds: [txId], chain: 'hedera' });
}

/** P&L from booked entries, in micro-USD. Aggregated in SQL so the cost stays flat as the ledger grows. */
export async function profitAndLoss() {
  const rows = await prisma.$queryRaw<{ type: string; category: string; n: number; usd: string }[]>`
    SELECT "type", "category", COUNT(*)::int AS n, COALESCE(SUM("usdMicro"::numeric), 0)::text AS usd
    FROM "LedgerEntry" GROUP BY "type", "category" ORDER BY "type", "category"`;
  const [customers] = await prisma.$queryRaw<{ n: number }[]>`
    SELECT COUNT(DISTINCT "counterparty")::int AS n FROM "LedgerEntry" WHERE "type" = 'REVENUE' AND "counterparty" IS NOT NULL`;
  const sum = (t: EntryType) => rows.filter((r) => r.type === t).reduce((a, r) => a + BigInt(r.usd), 0n);
  const byCategory: Record<string, string> = {};
  for (const r of rows) byCategory[`${r.type}:${r.category}`] = BigInt(r.usd).toString();
  const revenue = sum('REVENUE');
  const cost = sum('COST');
  return {
    revenueUsdMicro: revenue.toString(),
    costUsdMicro: cost.toString(),
    profitUsdMicro: (revenue - cost).toString(),
    equityInUsdMicro: sum('EQUITY_IN').toString(),
    payingCustomers: customers?.n ?? 0,
    entries: rows.reduce((a, r) => a + r.n, 0),
    byCategory,
  };
}

export const COUNTERPARTY_CAP = 100;

export type CounterpartyRow = { account: string; n: number; usd: string };

/** Revenue per paying counterparty, largest first, capped. */
export const revenueByCounterparty = (cap = COUNTERPARTY_CAP) =>
  prisma.$queryRaw<CounterpartyRow[]>`
    SELECT "counterparty" AS account, COUNT(*)::int AS n, COALESCE(SUM("usdMicro"::numeric), 0)::text AS usd
    FROM "LedgerEntry" WHERE "type" = 'REVENUE' AND "counterparty" IS NOT NULL
    GROUP BY "counterparty" ORDER BY SUM("usdMicro"::numeric) DESC, "counterparty" ASC LIMIT ${cap}`;
