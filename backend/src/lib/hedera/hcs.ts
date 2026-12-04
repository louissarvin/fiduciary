import { TopicCreateTransaction, TopicMessageSubmitTransaction } from '@hiero-ledger/sdk';
import type { Operator } from './operators.ts';
import { mirror, type TopicMessage } from './mirror.ts';

export const HCS_MAX_BYTES = 1024;

/** Private topic when `submitKey` is set (only the operator can post), open otherwise. No admin key: immutable. */
export async function createTopic(op: Operator, memo: string, open = false) {
  const tx = new TopicCreateTransaction().setTopicMemo(memo);
  if (!open) tx.setSubmitKey(op.key.publicKey);
  const rc = await (await tx.execute(op.client)).getReceipt(op.client);
  return rc.topicId!.toString();
}

/** Single-chunk publish; larger payloads must be summarized and hash-linked instead. */
export async function publish(op: Operator, topicId: string, msg: unknown) {
  const bytes = new TextEncoder().encode(JSON.stringify(msg));
  if (bytes.length > HCS_MAX_BYTES) throw new Error(`HCS message ${bytes.length} B over ${HCS_MAX_BYTES}`);
  const resp = await new TopicMessageSubmitTransaction().setTopicId(topicId).setMessage(bytes).setMaxChunks(1).execute(op.client);
  const rc = await resp.getReceipt(op.client);
  return { txId: resp.transactionId.toString(), seq: Number(rc.topicSequenceNumber!.toString()) };
}

/** Consensus timestamp of a published message; the mirror lags a few seconds. */
export async function messageTimestamp(topicId: string, seq: number, tries = 8): Promise<string | null> {
  for (let i = 0; i < tries; i++) {
    const m = await mirror<TopicMessage>(`/api/v1/topics/${topicId}/messages/${seq}`);
    if (m) return m.consensus_timestamp;
    await Bun.sleep(1_500);
  }
  return null;
}
