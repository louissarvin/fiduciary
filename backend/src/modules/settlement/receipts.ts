import { getTransaction } from '../../lib/hedera/mirror.ts';
import { toMirrorTxId } from '../../lib/hedera/ids.ts';

const sdkForm = (mirrorId: string) => {
  const [acct, secs, nanos] = mirrorId.split('-');
  return `${acct}@${secs}.${nanos}`;
};

/**
 * Outer batch row plus every inner from one mirror call; null until the mirror has it.
 * Inner rows carry parent_consensus_timestamp; ids are returned in SDK form to match innerTransactionIds.
 */
export async function mirrorBatch(outerSdkId: string, tries = 8) {
  const id = toMirrorTxId(outerSdkId);
  if (!id) throw new Error(`bad tx id ${outerSdkId}`);
  for (let i = 0; i < tries; i++) {
    const rows = await getTransaction(id);
    const outer = rows.find((r) => r.name === 'ATOMICBATCH' && !r.parent_consensus_timestamp);
    if (outer) {
      const inners = rows
        .filter((r) => r.parent_consensus_timestamp === outer.consensus_timestamp)
        .map((r) => ({ txId: sdkForm(r.transaction_id), status: r.result, consensusTs: r.consensus_timestamp }));
      return { status: outer.result, consensusTs: outer.consensus_timestamp, inners };
    }
    if (i < tries - 1) await Bun.sleep(2_000);
  }
  return null;
}

/** Per-inner statuses for a failed batch (lookup for executeBatch). */
export const mirrorInnerStatuses = async (outerSdkId: string) => (await mirrorBatch(outerSdkId))?.inners ?? null;
