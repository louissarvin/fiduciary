import { isAccountId } from '../../lib/hedera/ids.ts';
import { fetchBooks, type Books } from './books.ts';
import { relatedCore, type Core } from './graph.ts';
import { MirrorRun } from './mirrorRun.ts';
import { payerEvidence } from './patterns.ts';
import type { RelClass } from './scoring.ts';

export { classOf, combine } from './scoring.ts';

// Chapter classifies several claimants of one agent in a row; reuse the agent's books for a minute.
const TTL_MS = 60_000;
const contexts = new Map<string, { at: number; run: MirrorRun; books: Promise<Books>; core: Promise<Core> }>();

function context(auditee: string) {
  const hit = contexts.get(auditee);
  if (hit && Date.now() - hit.at < TTL_MS) return hit;
  const run = new MirrorRun();
  const books = fetchBooks(run, auditee);
  const core = books.then((b) => relatedCore(run, b));
  const ctx = { at: Date.now(), run, books, core };
  contexts.set(auditee, ctx);
  books.catch(() => contexts.delete(auditee));
  return ctx;
}

/**
 * How strongly `payer` looks like the auditee's own side: noisy-OR of graph and behaviour signals.
 * RELATED >= 80, SUSPECT 40 to 79, ARMS_LENGTH < 40. Signals are risk indicators, not findings of fact.
 */
export async function payerRelatedness(
  auditee: string,
  payer: string,
): Promise<{ score: number; class: 'RELATED' | 'SUSPECT' | 'ARMS_LENGTH'; evidence: { kind: string; weight: number; detail: string }[] }> {
  if (!isAccountId(auditee) || !isAccountId(payer)) throw new Error('invalid account id');
  const ctx = context(auditee);
  const [books, core] = await Promise.all([ctx.books, ctx.core]);
  const payments = books.legs.filter((l) => l.kind === 'X402_SALE' && l.counterparties[0] === payer);
  const r = await payerEvidence(ctx.run, books, core, payer, payments);
  return { score: r.score, class: r.class as RelClass, evidence: r.evidence };
}
