import { env, IS_TEST } from '../../config/main-config.ts';
import { AUDITOR, onBeforeClose } from './operators.ts';
import { HCS_MAX_BYTES, publish } from './hcs.ts';
import { toMirrorTxId } from './ids.ts';

export type TrailActor = 'AUDITOR' | 'TRUSTEE';
export type TrailAction =
  | 'ESTATE_CREATED'
  | 'TURNOVER_PULL'
  | 'BATCH_CLOSE'
  | 'IDENTITY_TRANSFER'
  | 'ERC8004_FEEDBACK'
  | 'CCA_CREATE'
  | 'CCA_SETTLE'
  | 'CCA_SWEEP'
  | 'OPINION_PUBLISHED'
  | 'DOCKET_ENTRY'
  | 'LEDGER_ENTRY';
export type TrailChain = 'hedera' | 'sepolia';

export type TrailEvent = {
  actor: TrailActor;
  action: TrailAction;
  ref: string;
  txIds: readonly (string | null | undefined)[];
  chain: TrailChain;
};

/** AUDIT_TRAIL message: Agent Kit's HcsAuditTrailHook facts (action, tx ids) as compact single-chunk JSON. */
export type TrailMessage = {
  v: 1;
  schema: 'fiduciary.audit-trail/1';
  ts: string;
  actor: TrailActor;
  action: TrailAction;
  ref: string;
  txIds: string[];
  more?: number; // tx ids dropped to stay in one chunk
  chain: TrailChain;
};

type Log = { warn: (o: object, m: string) => void; error: (o: object, m: string) => void };
export type TrailSend = (msg: TrailMessage) => Promise<unknown>;

const stderrLog: Log = {
  warn: (o, msg) => process.stderr.write(`${JSON.stringify({ level: 'warn', msg, ...o })}\n`),
  error: (o, msg) => process.stderr.write(`${JSON.stringify({ level: 'error', msg, ...o })}\n`),
};

const MAX_TX_IDS = 12;
const MAX_REF = 100;
// '0x' marks a skipped CCA step (nothing sent).
const isTx = (t: string | null | undefined): t is string => !!t && t !== '0x';
const size = (m: TrailMessage) => new TextEncoder().encode(JSON.stringify(m)).length;

/** Builds one message under HCS_MAX_BYTES, dropping trailing tx ids if needed. */
export function trailMessage(e: TrailEvent, now = new Date()): TrailMessage {
  // Hedera ids in mirror form (clickable on HashScan); EVM hashes pass through.
  const all = e.txIds.filter(isTx).map((t) => (toMirrorTxId(t) ?? t).slice(0, 80));
  const msg: TrailMessage = { v: 1, schema: 'fiduciary.audit-trail/1', ts: now.toISOString(), actor: e.actor, action: e.action, ref: e.ref.slice(0, MAX_REF), txIds: all.slice(0, MAX_TX_IDS), chain: e.chain };
  while (size(msg) > HCS_MAX_BYTES && msg.txIds.length) msg.txIds.pop();
  if (msg.txIds.length < all.length) msg.more = all.length - msg.txIds.length;
  return msg;
}

/**
 * Bounded in-process queue with retry. record() never throws or awaits, so business paths are never blocked;
 * when full the oldest entry is dropped and logged.
 */
export class AuditTrail {
  private queue: { msg: TrailMessage; tries: number }[] = [];
  private draining: Promise<void> | null = null;
  private running = false;
  dropped = 0;
  sent = 0;

  constructor(
    private send: TrailSend | null,
    public log: Log = stderrLog,
    private opts = { maxQueue: 500, maxTries: 5, baseDelayMs: 1_000 },
  ) {}

  record(e: TrailEvent) {
    if (!this.send) return;
    try {
      const msg = trailMessage(e);
      if (this.queue.length >= this.opts.maxQueue) {
        const old = this.queue.shift()!;
        this.dropped++;
        this.log.warn({ action: old.msg.action, ref: old.msg.ref }, 'audit trail queue full, dropped oldest');
      }
      this.queue.push({ msg, tries: 0 });
      if (!this.running) {
        this.running = true;
        this.draining = this.drain();
      }
    } catch (err) {
      this.log.error({ err: String(err), action: e.action }, 'audit trail record failed');
    }
  }

  get pending() {
    return this.queue.length;
  }

  /** Waits for the queue to empty or `timeoutMs`, whichever is first; used on shutdown and in tests. */
  async flush(timeoutMs = 5_000) {
    if (!this.running || !this.draining) return;
    let t: ReturnType<typeof setTimeout> | undefined;
    await Promise.race([this.draining, new Promise<void>((r) => (t = setTimeout(r, timeoutMs)))]);
    clearTimeout(t);
  }

  // `running` clears in the same tick the queue is seen empty, so a record() can never be stranded.
  private async drain() {
    try {
      await this.loop();
    } finally {
      this.running = false;
    }
  }

  private async loop() {
    while (this.queue.length) {
      // Off the queue while in flight, so an overflow drop never evicts it.
      const head = this.queue.shift()!;
      try {
        await this.send!(head.msg);
        this.sent++;
      } catch (err) {
        head.tries++;
        if (head.tries >= this.opts.maxTries) {
          this.dropped++;
          this.log.error({ err: String(err).slice(0, 300), action: head.msg.action, ref: head.msg.ref, tries: head.tries }, 'audit trail publish gave up');
          continue;
        }
        this.queue.unshift(head);
        await Bun.sleep(this.opts.baseDelayMs * 2 ** (head.tries - 1));
      }
    }
  }
}

// Off under bun test (NODE_ENV=test) and when the topic is unset.
const liveSend: TrailSend | null =
  env.HCS_AUDIT_TRAIL_TOPIC_ID && !IS_TEST ? (msg) => publish(AUDITOR, env.HCS_AUDIT_TRAIL_TOPIC_ID!, msg) : null;

export const auditTrail = new AuditTrail(liveSend);
onBeforeClose(() => auditTrail.flush(5_000));

/** Fire-and-forget entry point for call sites. */
export const trail = (e: TrailEvent) => auditTrail.record(e);
