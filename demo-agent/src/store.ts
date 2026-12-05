import { Database } from 'bun:sqlite';
import { randomBytes } from 'node:crypto';
import { buildEntry, type EntryInput } from './ledger-schema.ts';
import { burnPerDay } from './books.ts';

export type Purchase = {
  id: string;
  pay_key: string;
  customer: string;
  credits: number;
  remaining: number;
  asset: string;
  paid_atomic: string;
  tx_id: string;
  status: 'pending' | 'paid' | 'failed';
};
export type OutboxRow = { seq: number; type: string; body: string; created_ms: number; status: 'pending' | 'sent'; tx_id: string | null };

export class NoCreditsError extends Error {}

const newId = () => randomBytes(8).toString('hex');

/** Local books: SQLite is the source for seq numbers, credits and payables; HCS is the published copy. */
export class Store {
  readonly db: Database;

  constructor(path: string) {
    this.db = new Database(path, { create: true, strict: true });
    this.db.run('pragma journal_mode = wal');
    this.db.run('pragma busy_timeout = 5000');
    this.db.run('create table if not exists kv (k text primary key, v text not null)');
    this.db.run(`create table if not exists outbox (seq integer primary key, type text not null, body text not null,
      created_ms integer not null, status text not null check (status in ('pending','sent')), tx_id text, hcs_seq integer)`);
    this.db.run(`create table if not exists purchase (id text primary key, pay_key text unique not null, customer text not null,
      credits integer not null, remaining integer not null check (remaining >= 0), asset text not null, paid_atomic text not null,
      tx_id text not null, status text not null check (status in ('pending','paid','failed')), created_ms integer not null)`);
    this.db.run(`create table if not exists sale (id text primary key, pay_key text unique not null, customer text not null,
      asset text not null, amount_atomic text not null, tx_id text not null, status text not null, created_ms integer not null)`);
    this.db.run(`create table if not exists payable (supplier text not null, invoice_id text not null, amount_atomic text not null,
      due_ts text not null, memo text not null, paid_tx_id text, primary key (supplier, invoice_id))`);
    this.db.run('create table if not exists used_sig (hash text primary key, at_ms integer not null)');
  }

  get(k: string) {
    return (this.db.query('select v from kv where k = ?').get(k) as { v: string } | null)?.v ?? null;
  }
  set(k: string, v: string) {
    this.db.run('insert into kv (k, v) values (?, ?) on conflict(k) do update set v = excluded.v', [k, v]);
  }
  /** Atomic counter, returns the new value. */
  next(k: string) {
    return this.db.transaction(() => {
      const n = Number(this.get(k) ?? '0') + 1;
      this.set(k, String(n));
      return n;
    })();
  }

  /** Appends a validated ledger entry with the next seq. Call inside a transaction to tie it to a state change. */
  enqueue(input: EntryInput, now = new Date()) {
    const last = this.db.query('select max(seq) as m from outbox').get() as { m: number | null };
    const seq = (last.m ?? 0) + 1;
    const { text } = buildEntry(input, seq, now);
    this.db.run("insert into outbox (seq, type, body, created_ms, status) values (?, ?, ?, ?, 'pending')", [seq, input.type, text, now.getTime()]);
    return seq;
  }
  pending() {
    return this.db.query("select * from outbox where status = 'pending' order by seq").all() as OutboxRow[];
  }
  markSent(seq: number, txId: string, hcsSeq: number) {
    this.db.run("update outbox set status = 'sent', tx_id = ?, hcs_seq = ? where seq = ?", [txId, hcsSeq, seq]);
  }
  entry(seq: number) {
    return this.db.query('select * from outbox where seq = ?').get(seq) as OutboxRow | null;
  }
  hasEntry(type: string) {
    return !!this.db.query('select 1 from outbox where type = ? limit 1').get(type);
  }

  creditsOf(customer: string) {
    const r = this.db.query("select coalesce(sum(remaining), 0) as n from purchase where customer = ? and status = 'paid'").get(customer) as { n: number };
    return r.n;
  }
  totalCredits() {
    return (this.db.query("select coalesce(sum(remaining), 0) as n from purchase where status = 'paid'").get() as { n: number }).n;
  }

  /** Pending until the facilitator settles; never counts toward credits before then. */
  recordPurchase(p: { payKey: string; customer: string; credits: number; asset: string; paidAtomic: string; txId: string }) {
    const id = newId();
    this.db.run(
      "insert into purchase (id, pay_key, customer, credits, remaining, asset, paid_atomic, tx_id, status, created_ms) values (?, ?, ?, ?, 0, ?, ?, ?, 'pending', ?)",
      [id, p.payKey, p.customer, p.credits, p.asset, p.paidAtomic, p.txId, Date.now()],
    );
    return id;
  }

  /** Activates credits and books CREDIT_SOLD in one transaction. Returns null if no pending purchase matches. */
  settlePurchase(payKey: string, ledgerAsset: string) {
    return this.db.transaction(() => {
      const p = this.db.query("select * from purchase where pay_key = ? and status = 'pending'").get(payKey) as Purchase | null;
      if (!p) return null;
      this.db.run("update purchase set status = 'paid', remaining = credits where id = ?", [p.id]);
      const seq = this.enqueue({
        type: 'CREDIT_SOLD',
        customer: p.customer,
        credits: p.credits,
        paidAtomic: p.paid_atomic,
        txId: p.tx_id,
        purchaseId: p.id,
        customerCredits: this.creditsOf(p.customer),
        totalCredits: this.totalCredits(),
        ...(p.asset === ledgerAsset ? {} : { asset: p.asset }),
      });
      return { purchase: { ...p, status: 'paid' as const, remaining: p.credits }, seq };
    })();
  }

  failPurchase(payKey: string) {
    this.db.run("update purchase set status = 'failed' where pay_key = ? and status = 'pending'", [payKey]);
  }

  /** Consumes one credit FIFO by purchase and books CREDIT_USED atomically. */
  useCredit(customer: string, unitAtomic: string) {
    return this.db.transaction(() => {
      const p = this.db
        .query("select * from purchase where customer = ? and status = 'paid' and remaining > 0 order by created_ms, id limit 1")
        .get(customer) as Purchase | null;
      if (!p) throw new NoCreditsError('no credits left');
      this.db.run('update purchase set remaining = remaining - 1 where id = ?', [p.id]);
      const jobId = newId();
      const customerCredits = this.creditsOf(customer);
      const seq = this.enqueue({
        type: 'CREDIT_USED',
        customer,
        credits: 1,
        purchaseId: p.id,
        jobId,
        recognizedAtomic: unitAtomic,
        customerCredits,
        totalCredits: this.totalCredits(),
      });
      return { jobId, purchaseId: p.id, customerCredits, seq };
    })();
  }

  recordSale(s: { payKey: string; customer: string; asset: string; amountAtomic: string; txId: string }) {
    const id = newId();
    this.db.run(
      "insert into sale (id, pay_key, customer, asset, amount_atomic, tx_id, status, created_ms) values (?, ?, ?, ?, ?, ?, 'pending', ?)",
      [id, s.payKey, s.customer, s.asset, s.amountAtomic, s.txId, Date.now()],
    );
    return id;
  }

  settleSale(payKey: string, ledgerAsset: string) {
    return this.db.transaction(() => {
      const s = this.db.query("select * from sale where pay_key = ? and status = 'pending'").get(payKey) as
        | { id: string; customer: string; asset: string; amount_atomic: string; tx_id: string }
        | null;
      if (!s) return null;
      this.db.run("update sale set status = 'paid' where id = ?", [s.id]);
      return this.enqueue({
        type: 'REVENUE',
        customer: s.customer,
        amountAtomic: s.amount_atomic,
        txId: s.tx_id,
        jobId: s.id,
        ...(s.asset === ledgerAsset ? {} : { asset: s.asset }),
      });
    })();
  }

  failSale(payKey: string) {
    this.db.run("update sale set status = 'failed' where pay_key = ? and status = 'pending'", [payKey]);
  }

  addPayable(p: { supplier: string; invoiceId: string; amountAtomic: string; dueTs: string; memo: string }) {
    return this.db.transaction(() => {
      this.db.run('insert into payable (supplier, invoice_id, amount_atomic, due_ts, memo) values (?, ?, ?, ?, ?)', [
        p.supplier,
        p.invoiceId,
        p.amountAtomic,
        p.dueTs,
        p.memo,
      ]);
      return this.enqueue({ type: 'PAYABLE', ...p });
    })();
  }
  payable(supplier: string, invoiceId: string) {
    return this.db.query('select * from payable where supplier = ? and invoice_id = ?').get(supplier, invoiceId) as {
      amount_atomic: string;
      paid_tx_id: string | null;
    } | null;
  }
  markPayablePaid(supplier: string, invoiceId: string, amountAtomic: string, txId: string) {
    return this.db.transaction(() => {
      this.db.run('update payable set paid_tx_id = ? where supplier = ? and invoice_id = ? and paid_tx_id is null', [txId, supplier, invoiceId]);
      return this.enqueue({ type: 'PAYABLE_PAID', supplier, invoiceId, amountAtomic, txId });
    })();
  }
  unpaidPayables() {
    const rows = this.db.query('select amount_atomic from payable where paid_tx_id is null').all() as { amount_atomic: string }[];
    return rows.reduce((s, r) => s + BigInt(r.amount_atomic), 0n);
  }

  /** Prepaid liability in the ledger asset: remaining credits at the fixed unit price. */
  prepaidAtomic(unitAtomic: bigint) {
    return BigInt(this.totalCredits()) * unitAtomic;
  }

  burnPerDay(nowMs = Date.now()) {
    const rows = this.db.query("select type, body, created_ms from outbox where type in ('COST','PAYABLE')").all() as {
      type: string;
      body: string;
      created_ms: number;
    }[];
    return burnPerDay(
      rows.map((r) => ({ type: r.type, amountAtomic: (JSON.parse(r.body) as { amountAtomic: string }).amountAtomic, createdMs: r.created_ms })),
      nowMs,
    );
  }

  /** Records a signature hash once; false means replay. */
  claimSignature(hash: string) {
    const r = this.db.run('insert or ignore into used_sig (hash, at_ms) values (?, ?)', [hash, Date.now()]);
    return r.changes === 1;
  }
}
