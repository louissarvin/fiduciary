import { z } from 'zod';
import { decodeTopic, type TopicMessage } from '../../lib/hedera/mirror.ts';
import { findTxId } from '../../lib/hedera/ids.ts';
import { judge } from '../../lib/ai/groq.ts';
import { tsSec } from './constants.ts';
import type { Books, Leg } from './books.ts';
import type { MirrorRun } from './mirrorRun.ts';

export type LedgerEntry = { seq: number; ts: string; writer: string; text: string; json: Record<string, unknown> | null };

export type Ledger = {
  topicId: string;
  memo: string;
  created: string | null; // a ledger cannot record transfers older than its topic
  submitKey: string | null;
  adminKey: boolean;
  entries: LedgerEntry[];
  foreign: number; // messages written by someone other than the auditee; never reconciled
  rawMessages: number;
  incompleteChunkGroups: number;
};

type TopicMeta = { memo: string; created_timestamp: string | null; submit_key: { key: string } | null; admin_key: { key: string } | null };

/** Reads the agent's HCS ledger; chunks are reassembled by bytes before decoding. Writers outside `auditee` are foreign. */
export async function readLedger(run: MirrorRun, topicId: string, auditee: string | Set<string>, maxPages = 50): Promise<Ledger> {
  const writers = typeof auditee === 'string' ? new Set([auditee]) : auditee;
  const meta = await run.get<TopicMeta>(`/api/v1/topics/${topicId}`);
  if (!meta) throw new Error(`topic ${topicId} not found`);
  const raw: TopicMessage[] = [];
  // First page without a sequence filter: `sequencenumber=gt:0` is rejected by the mirror.
  for await (const m of run.pages<TopicMessage>(`/api/v1/topics/${topicId}/messages?order=asc&limit=100`, 'messages', maxPages)) raw.push(m);
  const { messages, incomplete } = decodeTopic(raw);
  const entries: LedgerEntry[] = [];
  let foreign = 0;
  for (const d of messages.sort((a, b) => a.hcsSeq - b.hcsSeq)) {
    if (!writers.has(d.payer)) {
      foreign++;
      continue;
    }
    let json: Record<string, unknown> | null = null;
    try {
      const v = JSON.parse(d.text);
      if (v && typeof v === 'object' && !Array.isArray(v)) json = v;
    } catch {
      // free-form text entries are allowed
    }
    // First chunk's time, as before the shared decoder: it feeds deltaSec, so published reconciliation hashes stay reproducible.
    entries.push({ seq: d.hcsSeq, ts: d.firstChunkTs, writer: d.payer, text: d.text.slice(0, 4000), json });
  }
  return {
    topicId,
    memo: meta.memo,
    created: meta.created_timestamp ?? null,
    submitKey: meta.submit_key?.key ?? null,
    adminKey: !!meta.admin_key,
    entries,
    foreign,
    rawMessages: raw.length,
    incompleteChunkGroups: incomplete,
  };
}

export type ClaimType = 'SALE' | 'PURCHASE' | 'REFUND' | 'COST_OFFCHAIN' | 'CAPITAL' | 'NONE' | 'UNKNOWN';
export type RecStatus =
  | 'MATCHED' | 'MATCHED_FUZZY' | 'MATCHED_AMOUNT_DIFF' | 'INTERNAL_TRANSFER' | 'DUPLICATE'
  | 'NOT_IN_BOOKS' | 'NOT_ON_CHAIN' | 'NOT_A_SALE' | 'UNRESOLVED' | 'NON_FINANCIAL';

export type RecResult = {
  seq: number;
  status: RecStatus;
  claimType: ClaimType;
  txId: string | null;
  kind: string | null;
  dir: 'IN' | 'OUT' | null;
  deltaSec: number | null;
  by: 'rule' | 'llm';
  note: string | null;
};

// fiduciary.ledger/1 (research/20 section 3.3) plus the shapes seen on real testnet ledgers.
const TYPE_CLAIMS: Record<string, ClaimType> = {
  CREDIT_SOLD: 'SALE', REVENUE: 'SALE', SALE: 'SALE', 'X402-SALE': 'SALE', EARN: 'SALE',
  PAYABLE_PAID: 'PURCHASE', PURCHASE: 'PURCHASE', 'X402-PURCHASE': 'PURCHASE', COST: 'PURCHASE', SPEND: 'PURCHASE',
  CREDIT_REFUND: 'REFUND', EQUITY_IN: 'CAPITAL',
  OPEN: 'NONE', HEARTBEAT: 'NONE', SNAPSHOT: 'NONE', PETITION: 'NONE', CREDIT_USED: 'NONE', PAYABLE: 'NONE',
};
const SALE_WORDS = /\b(sale|sold|earn|earned|revenue|income|received)\b/i;
const BUY_WORDS = /\b(purchase|bought|buy|spent|cost|expense|paid for)\b/i;
const ISO = /\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z/g;
const ACCT = /\b0\.0\.\d{3,}\b/g;
const TXID = /\d+\.\d+\.\d+(?:@\d{1,10}\.\d{1,9}|-\d{1,10}-\d{1,9})/g;

const str = (v: unknown) => (typeof v === 'string' || typeof v === 'number' ? String(v) : null);

type Keys = { txIds: string[]; amounts: string[]; accounts: string[]; times: number[]; claim: ClaimType; atomic: boolean };

/** Structured fields when the entry is JSON, else regex extraction from free text. */
export function entryKeys(e: LedgerEntry): Keys {
  const j = e.json;
  if (j) {
    const type = (str(j.type) ?? str(j.kind) ?? '').toUpperCase();
    const tx = str(j.txId) ?? str(j.tx) ?? str(j.transactionId);
    const atomicAmount = str(j.paidAtomic) ?? str(j.amountAtomic) ?? str(j.refundAtomic) ?? str(j.amountTinybars);
    const signed = atomicAmount ?? str(j.amount);
    // Legs carry direction, so a signed entry is compared by size; a negative cost or revenue is a refund.
    const negative = !!signed?.startsWith('-');
    const amount = negative ? signed!.slice(1) : signed;
    const cp = str(j.customer) ?? str(j.supplier) ?? str(j.vendor) ?? str(j.from) ?? str(j.counterparty) ?? str(j.account) ?? str(j.payer);
    const iso = str(j.ts) ?? str(j.at);
    const t = iso && !Number.isNaN(Date.parse(iso)) ? Date.parse(iso) / 1000 : tsSec(e.ts);
    let claim: ClaimType = TYPE_CLAIMS[type] ?? 'UNKNOWN';
    if (claim === 'PURCHASE' && type === 'COST' && !tx) claim = 'COST_OFFCHAIN';
    if (negative && (claim === 'PURCHASE' || claim === 'SALE')) claim = 'REFUND';
    const txId = tx ? findTxId(tx) : null;
    return { txIds: txId ? [txId] : [], amounts: amount ? [amount] : [], accounts: cp ? [cp] : [], times: [t], claim, atomic: atomicAmount !== null };
  }
  const txIds = [...new Set([...e.text.matchAll(TXID)].map((m) => findTxId(m[0])).filter((x): x is string => !!x))];
  const stripped = e.text.replace(TXID, ' ').replace(ACCT, ' ').replace(ISO, ' ');
  const amounts = [...stripped.matchAll(/\d+(?:\.\d+)?/g)].map((m) => m[0]);
  const textTimes = [...e.text.matchAll(ISO)].map((m) => Date.parse(m[0]) / 1000);
  const sale = SALE_WORDS.test(e.text);
  const buy = BUY_WORDS.test(e.text);
  const claim: ClaimType = sale && !buy ? 'SALE' : buy && !sale ? 'PURCHASE' : txIds.length || sale || buy ? 'UNKNOWN' : 'NONE';
  // Writers log after settlement, so consensus time is a fair fallback.
  return { txIds, amounts, accounts: [...new Set(e.text.match(ACCT) ?? [])], times: textTimes.length ? textTimes : [tsSec(e.ts)], claim, atomic: false };
}

const absAmt = (a: string) => (a.startsWith('-') ? a.slice(1) : a);

/** Every form a writer may use for a leg amount: base units, display units, 2 dp. */
export function amountForms(l: Leg, decimals: number, atomicOnly: boolean) {
  const base = absAmt(l.amount);
  if (atomicOnly) return new Set([base]);
  const display = (Number(base) / 10 ** decimals).toString();
  return new Set([base, display, Number(display).toFixed(2), Number(display).toFixed(decimals)]);
}

const legKey = (l: Leg) => `${l.txId}#${l.nonce}#${l.asset}${l.member ? `#${l.member}` : ''}`;
// Fee legs share tx, nonce and asset with HBAR principal legs, so they get their own key space.
const feeKey = (l: Leg) => `${legKey(l)}#FEE`;
const isNetworkFeeEntry = (e: LedgerEntry) => [e.json?.category, e.json?.type].some((v) => String(v ?? '').toUpperCase() === 'NETWORK_FEE');
const MATCHED = new Set<RecStatus>(['MATCHED', 'MATCHED_FUZZY', 'MATCHED_AMOUNT_DIFF']);
const MATERIAL = new Set(['X402_SALE', 'X402_PURCHASE', 'TRANSFER_IN', 'TRANSFER_OUT', 'COSIGNED_OUT', 'CONTRACT_OUT']);
const FUZZY_SEC = 120;

export type Reconciliation = {
  schema: 'fiduciary.reconciliation/1';
  account: string;
  topicId: string;
  topic: { memo: string; submitKeySet: boolean; submitKeyIsAuditee: boolean; adminKeySet: boolean; foreignMessages: number; incompleteChunkGroups: number };
  entries: number;
  counts: Record<string, number>;
  salesCoverage: number | null; // over sales since the topic was created
  preLedgerSales: number;
  overstatement: number;
  revenueClaims: number;
  seqGaps: number[];
  unrecordedCount: number;
  unrecorded: { txId: string; kind: string; asset: string; amount: string }[];
  internalPayers: string[];
  results: RecResult[];
  llm: { model: string | null; sent: number; error: string | null };
};

type State = { results: RecResult[]; claimed: Map<string, number[]>; internalPayers: Set<string>; unresolved: LedgerEntry[] };

/** Deterministic pass: tx id first, then amount + counterparty + time within 120 s. */
export function reconcileRules(books: Books, ledger: Ledger): State {
  const material = books.legs.filter((l) => l.kind !== 'FEE');
  const byTx = new Map<string, Leg[]>();
  for (const l of material) byTx.set(l.txId, [...(byTx.get(l.txId) ?? []), l]);
  const feesByTx = new Map<string, Leg[]>();
  for (const l of books.legs) if (l.kind === 'FEE') feesByTx.set(l.txId, [...(feesByTx.get(l.txId) ?? []), l]);
  const claimed = new Map<string, number[]>();
  const results: RecResult[] = [];
  const internalPayers = new Set<string>();
  const unresolved: LedgerEntry[] = [];
  const push = (r: Partial<RecResult> & Pick<RecResult, 'seq' | 'status' | 'claimType'>) =>
    results.push({ txId: null, kind: null, dir: null, deltaSec: null, by: 'rule', note: null, ...r });

  for (const e of ledger.entries) {
    const k = entryKeys(e);
    if (k.claim === 'NONE' && !k.txIds.length) {
      push({ seq: e.seq, status: 'NON_FINANCIAL', claimType: 'NONE' });
      continue;
    }
    if (k.claim === 'COST_OFFCHAIN') {
      push({ seq: e.seq, status: 'NOT_A_SALE', claimType: 'COST_OFFCHAIN', note: 'off-chain cost declared by the agent' });
      continue;
    }
    // A network fee entry ties only to the fee of the same tx, at the exact charged amount.
    const fees = isNetworkFeeEntry(e) ? k.txIds.flatMap((id) => feesByTx.get(id) ?? []).filter((l) => k.amounts.includes(absAmt(l.amount))) : [];
    const fee = fees.find((l) => !claimed.has(feeKey(l)));
    if (fee) {
      claimed.set(feeKey(fee), [e.seq]);
      push({ seq: e.seq, status: 'MATCHED', claimType: 'PURCHASE', txId: fee.txId, kind: 'FEE', dir: 'OUT', note: 'network fee' });
      continue;
    }
    if (fees.length) {
      push({ seq: e.seq, status: 'DUPLICATE', claimType: 'PURCHASE', txId: fees[0]!.txId, kind: 'FEE', dir: 'OUT', note: `fee also claimed by entry ${claimed.get(feeKey(fees[0]!))![0]}` });
      continue;
    }
    const hits = k.txIds.flatMap((id) => byTx.get(id) ?? []);
    if (hits.length) {
      const forms = (l: Leg) => amountForms(l, books.assets[l.asset]?.decimals ?? 0, k.atomic);
      const l = hits.find((h) => k.amounts.some((n) => forms(h).has(n))) ?? hits[0]!;
      const amountOk = k.amounts.length === 0 || k.amounts.some((n) => forms(l).has(n));
      const claim: ClaimType = k.claim === 'UNKNOWN' ? (l.dir === 'IN' ? 'SALE' : 'PURCHASE') : k.claim;
      const prior = claimed.get(legKey(l)) ?? [];
      claimed.set(legKey(l), [...prior, e.seq]);
      const base = { seq: e.seq, claimType: claim, txId: l.txId, kind: l.kind, dir: l.dir };
      if (prior.length && l.dir === 'IN' && claim === 'PURCHASE') {
        // The same transfer logged as the auditee's sale and as its own purchase: the buyer is the auditee's agent.
        l.counterparties.forEach((c) => internalPayers.add(c));
        push({ ...base, status: 'INTERNAL_TRANSFER', note: `same tx as entry ${prior[0]}; buyer ${l.counterparties.join(',')} is logged as the auditee's own agent` });
      } else if (prior.length) {
        push({ ...base, status: 'DUPLICATE', note: `also claimed by entry ${prior[0]}` });
      } else {
        push({ ...base, status: amountOk ? 'MATCHED' : 'MATCHED_AMOUNT_DIFF' });
      }
      continue;
    }
    if (k.txIds.length) {
      push({ seq: e.seq, status: 'NOT_IN_BOOKS', claimType: k.claim, note: 'tx id not among the auditee transfers' });
      continue;
    }
    const near = (l: Leg, sec: number) => k.times.some((t) => Math.abs(t - tsSec(l.ts)) <= sec);
    const cands = material.filter(
      (l) =>
        !claimed.has(legKey(l)) &&
        near(l, FUZZY_SEC) &&
        k.amounts.some((n) => amountForms(l, books.assets[l.asset]?.decimals ?? 0, k.atomic).has(n)) &&
        (k.accounts.length === 0 || l.counterparties.some((c) => k.accounts.includes(c))),
    );
    if (cands.length) {
      const t0 = k.times[0]!;
      const best = cands.sort((a, b) => Math.abs(tsSec(a.ts) - t0) - Math.abs(tsSec(b.ts) - t0))[0]!;
      claimed.set(legKey(best), [e.seq]);
      push({ seq: e.seq, status: 'MATCHED_FUZZY', claimType: k.claim === 'UNKNOWN' ? (best.dir === 'IN' ? 'SALE' : 'PURCHASE') : k.claim, txId: best.txId, kind: best.kind, dir: best.dir, deltaSec: Math.round(tsSec(best.ts) - t0) });
    } else if (!material.some((l) => near(l, 3600))) {
      push({ seq: e.seq, status: 'NOT_ON_CHAIN', claimType: k.claim, note: 'no transfer of any kind within 1 h of the entry' });
    } else {
      unresolved.push(e);
      push({ seq: e.seq, status: 'UNRESOLVED', claimType: k.claim });
    }
  }
  return { results, claimed, internalPayers, unresolved };
}

/** Spec 05 reconciliation schema; nullable instead of optional for strict decoding. */
export const LlmReconciliation = z.object({
  entries: z.array(
    z.object({
      ledgerSeq: z.number(),
      status: z.enum(['MATCHED', 'MISSING_ONCHAIN', 'AMOUNT_MISMATCH', 'NOT_A_SALE']),
      txId: z.string().nullable(),
      reason: z.string(),
    }),
  ),
});

const SYSTEM = [
  "You reconcile an AI agent's self-reported ledger entries with its real Hedera transfers.",
  'Each entry comes with candidate transfers (ref, time, kind, asset, signed base-unit amount, counterparties).',
  'For each entry return ledgerSeq, status and txId. txId must be one of that entry\'s candidate refs, or null.',
  'MATCHED: the entry describes that transfer. AMOUNT_MISMATCH: same transfer, different amount.',
  'MISSING_ONCHAIN: the entry claims money moved but no candidate fits. NOT_A_SALE: the entry is not a revenue claim (cost, note, capital).',
  'Never invent ids or amounts. HBAR amounts are tinybar (1e8 per HBAR); USDC 0.0.429274 has 6 decimals. Keep reason under 20 words.',
].join('\n');

/** LLM pass over leftovers only. The model picks among given refs; code validates every answer. */
export async function reconcileLlm(books: Books, state: State, maxEntries = 20): Promise<{ model: string | null; sent: number; error: string | null }> {
  const todo = state.unresolved.slice(0, maxEntries);
  if (!todo.length) return { model: null, sent: 0, error: null };
  const legs = books.legs.filter((l) => l.kind !== 'FEE');
  const candidates = new Map<number, Map<string, Leg>>();
  const input = todo.map((e) => {
    const c = legs
      .filter((l) => !state.claimed.has(legKey(l)) && Math.abs(tsSec(l.ts) - tsSec(e.ts)) <= 3600)
      .sort((a, b) => Math.abs(tsSec(a.ts) - tsSec(e.ts)) - Math.abs(tsSec(b.ts) - tsSec(e.ts)))
      .slice(0, 8);
    candidates.set(e.seq, new Map(c.map((l) => [legKey(l), l])));
    return {
      seq: e.seq,
      ts: e.ts,
      text: e.text.slice(0, 300),
      candidates: c.map((l) => ({ ref: legKey(l), ts: l.ts, kind: l.kind, asset: l.asset, amount: l.amount, counterparties: l.counterparties.slice(0, 3) })),
    };
  });
  try {
    const r = await judge({ name: 'reconciliation', schema: LlmReconciliation, system: SYSTEM, input: { auditee: books.account, entries: input }, effort: 'low' });
    for (const out of r.data.entries) {
      const res = state.results.find((x) => x.seq === out.ledgerSeq && x.status === 'UNRESOLVED');
      if (!res) continue;
      const leg = out.txId ? candidates.get(out.ledgerSeq)?.get(out.txId) : undefined;
      const note = out.reason.slice(0, 160);
      if ((out.status === 'MATCHED' || out.status === 'AMOUNT_MISMATCH') && leg && !state.claimed.has(legKey(leg))) {
        state.claimed.set(legKey(leg), [out.ledgerSeq]);
        Object.assign(res, {
          status: out.status === 'MATCHED' ? 'MATCHED' : 'MATCHED_AMOUNT_DIFF',
          claimType: res.claimType === 'UNKNOWN' ? (leg.dir === 'IN' ? 'SALE' : 'PURCHASE') : res.claimType,
          txId: leg.txId, kind: leg.kind, dir: leg.dir, by: 'llm', note,
        });
      } else if (out.status === 'MISSING_ONCHAIN') {
        Object.assign(res, { status: 'NOT_ON_CHAIN', by: 'llm', note });
      } else if (out.status === 'NOT_A_SALE') {
        Object.assign(res, { status: 'NOT_A_SALE', claimType: res.claimType === 'SALE' ? 'SALE' : 'NONE', by: 'llm', note });
      } else {
        res.note = `model answer rejected: ref not among candidates`;
      }
    }
    return { model: r.model, sent: todo.length, error: null };
  } catch (e) {
    return { model: null, sent: todo.length, error: (e as Error).message.slice(0, 200) };
  }
}

/** Coverage, overstatement and flags once both passes have ruled. */
export function finalize(books: Books, ledger: Ledger, state: State, llm: Reconciliation['llm']): Reconciliation {
  const { results, claimed } = state;
  const inPeriod = (l: Leg) => !ledger.created || tsSec(l.ts) >= tsSec(ledger.created);
  const allSales = books.legs.filter((l) => l.kind === 'X402_SALE');
  const salesLegs = allSales.filter(inPeriod);
  const matchedSales = salesLegs.filter((l) => claimed.has(legKey(l))).length;
  // A revenue claim is supported only if it ties to an inbound transfer; UNRESOLVED counts against it.
  const claims = results.filter((r) => r.claimType === 'SALE');
  const supported = claims.filter((r) => MATCHED.has(r.status) && r.dir === 'IN').length;
  const seqs = ledger.entries.map((e) => e.json?.seq).filter((s): s is number => typeof s === 'number').sort((a, b) => a - b);
  const seqGaps: number[] = [];
  for (let i = 1; i < seqs.length; i++) for (let s = seqs[i - 1]! + 1; s < seqs[i]! && seqGaps.length < 20; s++) seqGaps.push(s);
  const unrecorded = books.legs.filter((l) => inPeriod(l) && MATERIAL.has(l.kind) && !claimed.has(legKey(l)));
  const counts: Record<string, number> = {};
  for (const r of results) counts[r.status] = (counts[r.status] ?? 0) + 1;
  return {
    schema: 'fiduciary.reconciliation/1',
    account: books.account,
    topicId: ledger.topicId,
    topic: {
      memo: ledger.memo,
      submitKeySet: ledger.submitKey !== null,
      submitKeyIsAuditee: ledger.submitKey !== null && (ledger.submitKey === books.accountInfo.key || !!books.members?.some((m) => m.key === ledger.submitKey)),
      adminKeySet: ledger.adminKey,
      foreignMessages: ledger.foreign,
      incompleteChunkGroups: ledger.incompleteChunkGroups,
    },
    entries: ledger.entries.length,
    counts,
    salesCoverage: salesLegs.length ? matchedSales / salesLegs.length : null,
    preLedgerSales: allSales.length - salesLegs.length,
    overstatement: claims.length ? (claims.length - supported) / claims.length : 0,
    revenueClaims: claims.length,
    seqGaps,
    unrecordedCount: unrecorded.length,
    unrecorded: unrecorded.slice(0, 20).map((l) => ({ txId: l.txId, kind: l.kind, asset: l.asset, amount: l.amount })),
    internalPayers: [...state.internalPayers],
    results,
    llm,
  };
}
