import { decodeTopic, type DecodedMessage, type TopicMessage } from '../../lib/hedera/mirror.ts';
import { LedgerMessage } from './schema.ts';

export type CustomerPosition = {
  credits: number;
  creditsBought: number;
  paidAtomic: string;
  prepaidAtomic: string;
  paymentTxIds: string[]; // as reported by the agent in CREDIT_SOLD
  ackTxIds: string[]; // HCS submit txs of those entries, so they exist on the mirror
};
export type Invoice = { amountAtomic: string; paidAtomic: string; ackTxId: string | null; dueTs: string | null };
export type SupplierPosition = { outstandingAtomic: string; invoices: Record<string, Invoice> };
export type Heartbeat = {
  ts: string;
  hcsSeq: number;
  runwayHours: number | null;
  usdcAtomic: string | null;
  hbarTinybars: string | null;
  prepaidLiabilityAtomic: string | null;
  payablesAtomic: string | null;
  burnPerDayAtomic: string | null;
};
export type Petition = { ts: string; hcsSeq: number; txId: string | null; chapter: string; reason: string; runwayHours: number | null };

export type LedgerFold = {
  agent: string;
  asset: 'USDC' | 'HBAR';
  unitAtomic: string | null;
  customers: Record<string, CustomerPosition>;
  prepaidLiabilityAtomic: string;
  suppliers: Record<string, SupplierPosition>;
  payablesAtomic: string;
  cash: { inflowsAtomic: string; outflowsAtomic: string; equityInAtomic: string; netAtomic: string; otherAssetInflows: Record<string, string> };
  lastHeartbeat: Heartbeat | null;
  runwayHours: number | null;
  petition: Petition | null;
  lastAgentMessageTs: string | null;
  issues: string[];
  counts: { messages: number; counted: number; foreign: number; invalid: number; duplicates: number };
};

const MAX_ISSUES = 50;

const assetOf = (a: string | undefined): 'USDC' | 'HBAR' => (a === '0.0.0' || a?.toUpperCase() === 'HBAR' ? 'HBAR' : 'USDC');

type Customer = { credits: bigint; bought: bigint; paid: bigint; payments: string[]; acks: string[]; reported?: number };
type OpenInvoice = { amount: bigint; paid: bigint; ack: string | null; due: string | null };

/** Fold state between messages; carries Maps, Sets and bigints, so persist it with `encodeFold`. */
export type FoldSnapshot = {
  issues: string[];
  counts: LedgerFold['counts'];
  asset: 'USDC' | 'HBAR';
  unit: bigint | null;
  cust: Map<string, Customer>;
  inv: Map<string, Map<string, OpenInvoice>>;
  seenPayments: Set<string>;
  inflows: bigint;
  otherInflows: Map<string, bigint>;
  outflows: bigint;
  equity: bigint;
  lastHeartbeat: Heartbeat | null;
  petition: Petition | null;
  lastAgentTs: string | null;
  lastSeq: number | null;
  seqs: Set<number>;
};

const emptyFold = (): FoldSnapshot => ({
  issues: [],
  counts: { messages: 0, counted: 0, foreign: 0, invalid: 0, duplicates: 0 },
  asset: 'USDC',
  unit: null,
  cust: new Map(),
  inv: new Map(),
  seenPayments: new Set(),
  inflows: 0n,
  otherInflows: new Map(),
  outflows: 0n,
  equity: 0n,
  lastHeartbeat: null,
  petition: null,
  lastAgentTs: null,
  lastSeq: null,
  seqs: new Set(),
});

// Tags keep bigints, Maps and Sets intact through a JSON column; no state object has agent-chosen keys.
export const encodeFold = (s: FoldSnapshot): unknown =>
  JSON.parse(JSON.stringify(s, (_k, v) => (typeof v === 'bigint' ? { $n: v.toString() } : v instanceof Map ? { $m: [...v] } : v instanceof Set ? { $s: [...v] } : v)));
export const decodeFold = (j: unknown): FoldSnapshot =>
  JSON.parse(JSON.stringify(j), (_k, v) => (v && typeof v === 'object' && !Array.isArray(v) ? ('$n' in v ? BigInt(v.$n) : '$m' in v ? new Map(v.$m) : '$s' in v ? new Set(v.$s) : v) : v));

/**
 * Folds an agent's fiduciary.ledger/1 topic into obligations. Only messages paid by the agent count;
 * everything else is skipped and reported in `issues`. Amounts are atomic in the ledger's asset.
 */
export function foldLedger(msgs: TopicMessage[], agent: string): LedgerFold {
  const f = createFold(agent);
  f.apply(decodeTopic(msgs).messages);
  return f.result();
}

/** Resumable fold: `apply` decoded messages in completion order (as `decodeTopic` emits them), `result` at any point. */
export function createFold(agent: string, from: FoldSnapshot = emptyFold()) {
  const { issues, counts, cust, inv, seenPayments, otherInflows, seqs } = from;
  let { asset, unit, inflows, outflows, equity, lastHeartbeat, petition, lastAgentTs, lastSeq } = from;
  const flag = (s: string) => {
    if (issues.length < MAX_ISSUES) issues.push(s);
  };
  // Payments in another asset than OPEN.asset are kept apart; liability stays credits x unit.
  const inLedgerAsset = (a: string | undefined, amount: bigint) => {
    if (a === undefined || assetOf(a) === asset) return true;
    otherInflows.set(assetOf(a), (otherInflows.get(assetOf(a)) ?? 0n) + amount);
    return false;
  };

  const customer = (id: string) => {
    let c = cust.get(id);
    if (!c) cust.set(id, (c = { credits: 0n, bought: 0n, paid: 0n, payments: [], acks: [] }));
    return c;
  };
  const unitFor = (c: { bought: bigint; paid: bigint }) => unit ?? (c.bought > 0n ? c.paid / c.bought : 0n);
  // Each payment can back only one ledger entry; replays of the same tx are ignored.
  const once = (kind: string, txId: string | undefined, at: number) => {
    if (!txId) return true;
    const k = `${kind}:${txId}`;
    if (seenPayments.has(k)) {
      counts.duplicates++;
      flag(`#${at} duplicate ${kind} for ${txId}`);
      return false;
    }
    seenPayments.add(k);
    return true;
  };

  const apply = (msgs: DecodedMessage[]) => {
    for (const m of msgs) {
      counts.messages++;
      if (m.payer !== agent) {
        counts.foreign++;
        flag(`#${m.hcsSeq} not paid by agent (${m.payer})`);
        continue;
      }
      lastAgentTs = m.ts;
      let parsed: LedgerMessage;
      try {
        const r = LedgerMessage.safeParse(JSON.parse(m.text));
        if (!r.success) throw new Error(r.error.issues[0]?.message ?? 'schema');
        parsed = r.data;
      } catch {
        counts.invalid++;
        flag(`#${m.hcsSeq} not a fiduciary.ledger/1 entry`);
        continue;
      }
      counts.counted++;

      if (parsed.seq !== undefined) {
        if (seqs.has(parsed.seq)) flag(`#${m.hcsSeq} repeats seq ${parsed.seq}`);
        else if (lastSeq !== null && parsed.seq !== lastSeq + 1) flag(`#${m.hcsSeq} seq gap ${lastSeq} -> ${parsed.seq}`);
        seqs.add(parsed.seq);
        lastSeq = Math.max(lastSeq ?? 0, parsed.seq);
      }

      switch (parsed.type) {
        case 'OPEN':
          asset = assetOf(parsed.asset);
          if (parsed.creditUnitAtomic) unit = BigInt(parsed.creditUnitAtomic);
          break;
        case 'CREDIT_SOLD': {
          if (!once('SALE', parsed.txId, m.hcsSeq)) break;
          const c = customer(parsed.customer);
          c.credits += BigInt(parsed.credits);
          c.payments.push(parsed.txId);
          if (m.txId) c.acks.push(m.txId);
          c.reported = parsed.customerCredits;
          if (inLedgerAsset(parsed.asset, BigInt(parsed.paidAtomic))) {
            c.bought += BigInt(parsed.credits);
            c.paid += BigInt(parsed.paidAtomic);
            inflows += BigInt(parsed.paidAtomic);
          } else if (unit === null) flag(`#${m.hcsSeq} credits paid in ${parsed.asset} with no OPEN unit price`);
          break;
        }
        case 'CREDIT_USED': {
          const c = customer(parsed.customer);
          c.credits -= BigInt(parsed.credits);
          c.reported = parsed.customerCredits;
          if (c.credits < 0n) {
            flag(`#${m.hcsSeq} ${parsed.customer} used more credits than bought`);
            c.credits = 0n;
          }
          break;
        }
        case 'CREDIT_REFUND': {
          if (!once('REFUND', parsed.txId, m.hcsSeq)) break;
          const c = customer(parsed.customer);
          c.credits -= BigInt(parsed.credits);
          c.reported = parsed.customerCredits;
          if (c.credits < 0n) {
            flag(`#${m.hcsSeq} ${parsed.customer} refunded more credits than held`);
            c.credits = 0n;
          }
          outflows += BigInt(parsed.refundAtomic);
          break;
        }
        case 'REVENUE':
          if (once('REVENUE', parsed.txId, m.hcsSeq) && inLedgerAsset(parsed.asset, BigInt(parsed.amountAtomic))) inflows += BigInt(parsed.amountAtomic);
          break;
        case 'PAYABLE': {
          const s = inv.get(parsed.supplier) ?? new Map();
          inv.set(parsed.supplier, s);
          if (s.has(parsed.invoiceId)) {
            counts.duplicates++;
            flag(`#${m.hcsSeq} invoice ${parsed.invoiceId} acknowledged twice`);
            break;
          }
          s.set(parsed.invoiceId, { amount: BigInt(parsed.amountAtomic), paid: 0n, ack: m.txId, due: parsed.dueTs ?? null });
          break;
        }
        case 'PAYABLE_PAID': {
          if (!once('PAYABLE_PAID', parsed.txId, m.hcsSeq)) break;
          const i = inv.get(parsed.supplier)?.get(parsed.invoiceId);
          const amt = BigInt(parsed.amountAtomic);
          outflows += amt;
          if (!i) {
            flag(`#${m.hcsSeq} payment for unknown invoice ${parsed.supplier}/${parsed.invoiceId}`);
            break;
          }
          i.paid += amt;
          if (i.paid > i.amount) {
            flag(`#${m.hcsSeq} invoice ${parsed.invoiceId} overpaid`);
            i.paid = i.amount;
          }
          break;
        }
        case 'COST':
          if (once('COST', parsed.txId, m.hcsSeq)) outflows += BigInt(parsed.amountAtomic);
          break;
        case 'EQUITY_IN':
          if (once('EQUITY', parsed.txId, m.hcsSeq)) {
            inflows += BigInt(parsed.amountAtomic);
            equity += BigInt(parsed.amountAtomic);
          }
          break;
        case 'HEARTBEAT':
          lastHeartbeat = {
            ts: m.ts,
            hcsSeq: m.hcsSeq,
            runwayHours: parsed.runwayHours ?? null,
            usdcAtomic: parsed.usdcAtomic ?? null,
            hbarTinybars: parsed.hbarTinybars ?? null,
            prepaidLiabilityAtomic: parsed.prepaidLiabilityAtomic ?? null,
            payablesAtomic: parsed.payablesAtomic ?? null,
            burnPerDayAtomic: parsed.burnPerDayAtomic ?? null,
          };
          break;
        case 'PETITION':
          petition = {
            ts: m.ts,
            hcsSeq: m.hcsSeq,
            txId: m.txId,
            chapter: parsed.chapter ?? 'auto',
            reason: parsed.reason ?? '',
            runwayHours: parsed.runwayHours ?? null,
          };
          break;
        case 'SNAPSHOT':
          break;
      }
    }
  };

  const result = (): LedgerFold => {
    const customers: Record<string, CustomerPosition> = {};
    let prepaid = 0n;
    for (const [id, c] of cust) {
      const liability = c.credits * unitFor(c);
      prepaid += liability;
      if (c.reported !== undefined && BigInt(c.reported) !== c.credits) flag(`${id} agent reports ${c.reported} credits, fold has ${c.credits}`);
      customers[id] = {
        credits: Number(c.credits),
        creditsBought: Number(c.bought),
        paidAtomic: c.paid.toString(),
        prepaidAtomic: liability.toString(),
        paymentTxIds: c.payments,
        ackTxIds: c.acks,
      };
    }

    const suppliers: Record<string, SupplierPosition> = {};
    let payables = 0n;
    for (const [id, s] of inv) {
      let open = 0n;
      const invoices: Record<string, Invoice> = {};
      for (const [invoiceId, i] of s) {
        open += i.amount - i.paid;
        invoices[invoiceId] = { amountAtomic: i.amount.toString(), paidAtomic: i.paid.toString(), ackTxId: i.ack, dueTs: i.due };
      }
      payables += open;
      suppliers[id] = { outstandingAtomic: open.toString(), invoices };
    }

    return {
      agent,
      asset,
      unitAtomic: unit?.toString() ?? null,
      customers,
      prepaidLiabilityAtomic: prepaid.toString(),
      suppliers,
      payablesAtomic: payables.toString(),
      cash: {
        inflowsAtomic: inflows.toString(),
        outflowsAtomic: outflows.toString(),
        equityInAtomic: equity.toString(),
        netAtomic: (inflows - outflows).toString(),
        otherAssetInflows: Object.fromEntries([...otherInflows].map(([k, v]) => [k, v.toString()])),
      },
      lastHeartbeat,
      runwayHours: lastHeartbeat?.runwayHours ?? null,
      petition,
      lastAgentMessageTs: lastAgentTs,
      issues,
      counts,
    };
  };

  const snapshot = (): FoldSnapshot => ({ issues, counts, asset, unit, cust, inv, seenPayments, inflows, otherInflows, outflows, equity, lastHeartbeat, petition, lastAgentTs, lastSeq, seqs });
  return { apply, result, snapshot };
}

/** Cash not already owed: balance minus prepaid credit and open payables, in the ledger's asset. */
export function solvency(fold: Pick<LedgerFold, 'prepaidLiabilityAtomic' | 'payablesAtomic'>, balanceAtomic: bigint) {
  const owed = BigInt(fold.prepaidLiabilityAtomic) + BigInt(fold.payablesAtomic);
  const free = balanceAtomic - owed;
  return { balanceAtomic: balanceAtomic.toString(), owedAtomic: owed.toString(), freeCashAtomic: free.toString(), insolvent: free < 0n };
}

/** Mirror consensus timestamp ("secs.nanos") to unix seconds. */
export const tsSec = (ts: string) => Number(ts.split('.')[0]);
