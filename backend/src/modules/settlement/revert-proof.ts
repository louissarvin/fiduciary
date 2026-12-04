import type { MirrorTx } from '../../lib/hedera/mirror.ts';

/**
 * Mirror evidence that a failed HIP-551 batch moved nothing: the outer row failed, and no inner row
 * carries a balance leg (HBAR or token) for any watched account. Fee legs belong to the payer, never watched.
 */
export function batchRevertProof(rows: Pick<MirrorTx, 'transaction_id' | 'name' | 'result' | 'consensus_timestamp' | 'parent_consensus_timestamp' | 'transfers' | 'token_transfers'>[], watched: string[]) {
  const outer = rows.find((r) => r.name === 'ATOMICBATCH' && !r.parent_consensus_timestamp);
  if (!outer) return { ok: false as const, reason: 'outer batch not on mirror' };
  const inners = rows.filter((r) => r.parent_consensus_timestamp === outer.consensus_timestamp);
  const legs = inners.flatMap((r) =>
    [...r.transfers, ...r.token_transfers].filter((t) => watched.includes(t.account) && t.amount !== 0).map((t) => ({ txId: r.transaction_id, account: t.account, amount: t.amount })),
  );
  const view = { outer: { txId: outer.transaction_id, result: outer.result }, inners: inners.map((r) => ({ txId: r.transaction_id, result: r.result })), legs };
  if (outer.result === 'SUCCESS') return { ok: false as const, reason: 'batch succeeded', ...view };
  if (legs.length) return { ok: false as const, reason: 'an inner moved value for a watched account', ...view };
  return { ok: true as const, ...view };
}
