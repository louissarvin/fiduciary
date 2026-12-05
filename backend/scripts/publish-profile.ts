// Inscribes Fiduciary's HCS-11 profile as an HCS-1 file (topic owned by AUDITOR) and points AUDITOR's account memo at it.
// Idempotent: if the memo already references a topic holding the same bytes, nothing is sent.
// Usage: bun scripts/publish-profile.ts   (then add the printed HCS_PROFILE_TOPIC_ID to .env)
import { AccountUpdateTransaction, TopicCreateTransaction } from '@hiero-ledger/sdk';
import { mkdirSync, writeFileSync } from 'node:fs';
import { env } from '../src/config/main-config.ts';
import { publish } from '../src/lib/hedera/hcs.ts';
import { hashscanTx, toMirrorTxId } from '../src/lib/hedera/ids.ts';
import { getAccount, getTopic, getTransaction, topicMessages } from '../src/lib/hedera/mirror.ts';
import { AUDITOR, closeOperators } from '../src/lib/hedera/operators.ts';
import { decodeHcs1, encodeHcs1, hcs11AccountMemo, hcs1Hrl, parseHcs11AccountMemo, sha256Hex } from '../src/modules/discovery/hcs1.ts';
import { Hcs11AgentProfile, hcs11Profile } from '../src/modules/discovery/identity.ts';

const OUT = new URL('./out/hcs11-profile.json', import.meta.url);
const MIME = 'application/json';

const memoOf = async (id: string) => {
  const a = await getAccount(id);
  if (!a) throw new Error(`account ${id} not on mirror`);
  return (a as typeof a & { memo?: string }).memo ?? '';
};

/** Reads an HCS-1 topic back from the mirror and checks it is a valid, AUDITOR-only, immutable file. */
async function readBack(topicId: string, expectChunks?: number) {
  for (let i = 0; i < 20; i++) {
    const [topic, msgs] = await Promise.all([getTopic(topicId), topicMessages(topicId, 5)]);
    if (topic && (expectChunks === undefined || msgs.length >= expectChunks)) {
      if (topic.admin_key) throw new Error(`HCS-1 topic ${topicId} has an admin key`);
      if (topic.submit_key?.key !== AUDITOR.key.publicKey.toStringRaw()) throw new Error(`HCS-1 topic ${topicId} submit key is not AUDITOR`);
      const foreign = msgs.filter((m) => m.payer_account_id !== AUDITOR.id || m.chunk_info?.total !== 1);
      if (foreign.length) throw new Error(`HCS-1 topic ${topicId} has ${foreign.length} unexpected messages`);
      const chunks = msgs.map((m) => JSON.parse(Buffer.from(m.message, 'base64').toString('utf8')) as unknown);
      return { memo: topic.memo, ...decodeHcs1(topic.memo, chunks), messages: msgs.length };
    }
    await Bun.sleep(2_000);
  }
  throw new Error(`HCS-1 topic ${topicId} not readable on mirror`);
}

/** HCS-1 topic: submit key AUDITOR, no admin key (spec: topics with an admin key are invalid). */
async function createFileTopic(memo: string) {
  const resp = await new TopicCreateTransaction().setTopicMemo(memo).setSubmitKey(AUDITOR.key.publicKey).execute(AUDITOR.client);
  const rc = await resp.getReceipt(AUDITOR.client);
  return { topicId: rc.topicId!.toString(), txId: resp.transactionId.toString() };
}

const feeOf = async (txId: string) => (await getTransaction(toMirrorTxId(txId)!))[0]?.charged_tx_fee ?? null;

async function main() {
  if (!env.PUBLIC_URL.startsWith('https://')) console.error(`warn: PUBLIC_URL is ${env.PUBLIC_URL}; profile omits URLs, re-run after deploy`);
  const profile = Hcs11AgentProfile.parse(hcs11Profile());
  const file = new TextEncoder().encode(JSON.stringify(profile));
  const sha256 = sha256Hex(file);

  const memoBefore = await memoOf(AUDITOR.id);
  const current = parseHcs11AccountMemo(memoBefore);
  if (memoBefore && !current) throw new Error(`AUDITOR memo is in use (${JSON.stringify(memoBefore)}); refusing to overwrite`);
  if (current) {
    const existing = await readBack(current).catch(() => null);
    if (existing && sha256Hex(existing.file) === sha256) {
      console.log(JSON.stringify({ action: 'unchanged', topicId: current, hrl: hcs1Hrl(current), sha256 }, null, 1));
      console.log(`HCS_PROFILE_TOPIC_ID=${current}`);
      return;
    }
  }

  const { memo, chunks } = encodeHcs1(file, MIME);
  const { topicId, txId: createTxId } = await createFileTopic(memo);
  const submits: { o: number; txId: string; seq: number }[] = [];
  for (const ch of chunks) submits.push({ o: ch.o, ...(await publish(AUDITOR, topicId, ch)) });

  const back = await readBack(topicId, chunks.length);
  if (!Buffer.from(back.file).equals(Buffer.from(file))) throw new Error('read-back bytes differ from the inscribed profile');

  const accountMemo = hcs11AccountMemo(topicId);
  const upd = await new AccountUpdateTransaction().setAccountId(AUDITOR.id).setAccountMemo(accountMemo).execute(AUDITOR.client);
  await upd.getReceipt(AUDITOR.client);
  const memoTxId = upd.transactionId.toString();

  let memoAfter = '';
  for (let i = 0; i < 15 && memoAfter !== accountMemo; i++, await Bun.sleep(2_000)) memoAfter = await memoOf(AUDITOR.id);
  if (memoAfter !== accountMemo) throw new Error(`account memo not visible on mirror: ${JSON.stringify(memoAfter)}`);

  const txIds = [createTxId, ...submits.map((s) => s.txId), memoTxId];
  const fees = await Promise.all(txIds.map(feeOf));
  const record = {
    at: new Date().toISOString(),
    account: AUDITOR.id,
    topicId,
    hrl: hcs1Hrl(topicId),
    topicMemo: memo,
    createTx: { txId: createTxId, url: hashscanTx(toMirrorTxId(createTxId)!) },
    sha256,
    bytes: file.length,
    chunks: chunks.length,
    submits: submits.map((s) => ({ ...s, url: hashscanTx(toMirrorTxId(s.txId)!) })),
    accountMemo: { before: memoBefore, after: memoAfter, txId: memoTxId, url: hashscanTx(toMirrorTxId(memoTxId)!) },
    verified: { mirrorMessages: back.messages, mimeType: back.mimeType, hashMatchesMemo: true, bytesEqual: true },
    feesTinybar: { total: fees.reduce<number>((a, f) => a + (f ?? 0), 0), perTx: Object.fromEntries(txIds.map((t, i) => [t, fees[i]])) },
    profile,
  };
  mkdirSync(new URL('./out/', import.meta.url), { recursive: true });
  writeFileSync(OUT, `${JSON.stringify(record, null, 1)}\n`);
  console.log(JSON.stringify({ ...record, profile: undefined }, null, 1));
  console.log(`HCS_PROFILE_TOPIC_ID=${topicId}`);
}

try {
  await main();
} catch (e) {
  console.error(`publish-profile failed: ${(e as Error).message.split('\n')[0]}`);
  process.exitCode = 1;
} finally {
  await closeOperators();
}
