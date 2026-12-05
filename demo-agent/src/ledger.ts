import type { FastifyBaseLogger } from 'fastify';
import type { Store } from './store.ts';
import { publish, type Operator } from './hedera.ts';

/** Publishes the outbox to the agent's ledger topic strictly in seq order, so a failed send never leaves a gap. */
export class Ledger {
  private chain: Promise<void> = Promise.resolve();

  constructor(
    private readonly store: Store,
    private readonly op: Operator,
    private readonly topicId: string,
    private readonly log: Pick<FastifyBaseLogger, 'info' | 'error'>,
  ) {}

  /** Sends every pending row; stops at the first failure and leaves the rest for the next flush. */
  flush(): Promise<void> {
    const run = this.chain.then(async () => {
      for (const row of this.store.pending()) {
        try {
          const r = await publish(this.op, this.topicId, row.body);
          this.store.markSent(row.seq, r.txId, r.seq);
          this.log.info({ ledgerSeq: row.seq, type: row.type, txId: r.txId, hcsSeq: r.seq }, 'ledger entry published');
        } catch (e) {
          this.log.error({ ledgerSeq: row.seq, type: row.type, err: (e as Error).message }, 'ledger publish failed, will retry');
          return;
        }
      }
    });
    this.chain = run.catch(() => undefined);
    return run;
  }

  /** Flushes and returns the HCS tx id of `seq`, or null if it is still queued. */
  async sent(seq: number) {
    await this.flush();
    return this.store.entry(seq)?.tx_id ?? null;
  }
}
