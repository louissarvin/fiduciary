import { Client, Hbar, PrivateKey, TopicCreateTransaction, TopicMessageSubmitTransaction, TransferTransaction } from '@hiero-ledger/sdk';
import { HCS_MAX_BYTES } from './ledger-schema.ts';

export type Operator = { id: string; key: PrivateKey; evm: `0x${string}`; client: Client };

// One client per operator: execute() always adds the executing client's operator signature.
export function makeOperator(id: string, rawKey: string): Operator {
  const key = PrivateKey.fromStringECDSA(rawKey);
  const client = Client.forTestnet({ scheduleNetworkUpdate: false }).setOperator(id, key);
  return { id, key, evm: `0x${key.publicKey.toEvmAddress()}`, client };
}

const MIRROR = process.env.MIRROR_URL || 'https://testnet.mirrornode.hedera.com';

/** GET a mirror path. Null on 404; retries 429 and 5xx. */
export async function mirror<T>(path: string, attempt = 0): Promise<T | null> {
  let res: Response;
  try {
    res = await fetch(MIRROR + path, { signal: AbortSignal.timeout(10_000) });
  } catch (e) {
    if (attempt < 3) return retry(path, attempt);
    throw e;
  }
  if (res.status === 404) return null;
  if ((res.status === 429 || res.status >= 500) && attempt < 3) return retry(path, attempt);
  if (!res.ok) throw new Error(`mirror ${res.status} ${path}`);
  return (await res.json()) as T;
}
const retry = async <T>(path: string, attempt: number) => {
  await Bun.sleep(400 * 2 ** attempt);
  return mirror<T>(path, attempt + 1);
};

export type MirrorAccount = {
  account: string;
  evm_address: string;
  key: { _type: string; key: string } | null;
  balance: { balance: number; tokens: { token_id: string; balance: number }[] };
};
export const getAccount = (idOrEvm: string) => mirror<MirrorAccount>(`/api/v1/accounts/${encodeURIComponent(idOrEvm)}?transactions=false`);

export async function balances(account: string) {
  const a = await getAccount(account);
  if (!a) throw new Error(`account ${account} not found on mirror`);
  const usdc = a.balance.tokens.find((t) => t.token_id === '0.0.429274')?.balance ?? 0;
  return { hbarTinybars: BigInt(a.balance.balance), usdcAtomic: BigInt(usdc) };
}

export type ExchangeRate = { current_rate: { cent_equivalent: number; hbar_equivalent: number; expiration_time: number } };
export async function exchangeRate() {
  const r = await mirror<ExchangeRate>('/api/v1/network/exchangerate');
  if (!r) throw new Error('mirror exchange rate unavailable');
  return r.current_rate;
}

/** SDK form `0.0.x@s.nnnnnnnnn` to mirror form `0.0.x-s-nnnnnnnnn`. */
export const toMirrorTxId = (id: string) => {
  const m = /^(0\.0\.\d+)@(\d+)\.(\d+)$/.exec(id);
  return m ? `${m[1]}-${m[2]}-${m[3]!.padStart(9, '0')}` : id;
};
/** Either form to SDK form with 9-digit nanos. */
export const toSdkTxId = (id: string) => {
  const sdk = /^(0\.0\.\d+)@(\d+)\.(\d+)$/.exec(id);
  if (sdk) return `${sdk[1]}@${sdk[2]}.${sdk[3]!.padStart(9, '0')}`;
  const mir = /^(0\.0\.\d+)-(\d+)-(\d+)$/.exec(id);
  return mir ? `${mir[1]}@${mir[2]}.${mir[3]!.padStart(9, '0')}` : id;
};

type MirrorTx = { result: string; transfers: { account: string; amount: number }[] };

/** Confirms on the mirror that `to` received exactly `amount` tinybar from `from` in a successful tx. Retries for mirror lag. */
export async function verifyHbarTransfer(txId: string, from: string, to: string, tries = 10) {
  for (let i = 0; i < tries; i++) {
    const r = await mirror<{ transactions: MirrorTx[] }>(`/api/v1/transactions/${toMirrorTxId(txId)}`);
    const tx = r?.transactions[0];
    if (tx) {
      if (tx.result !== 'SUCCESS') throw new Error(`tx ${txId} result ${tx.result}`);
      const credit = tx.transfers.filter((t) => t.account === to).reduce((s, t) => s + BigInt(t.amount), 0n);
      const debit = tx.transfers.filter((t) => t.account === from).reduce((s, t) => s + BigInt(t.amount), 0n);
      if (credit <= 0n || debit > -credit) throw new Error(`tx ${txId} is not a transfer ${from} -> ${to}`);
      return credit;
    }
    await Bun.sleep(1_500);
  }
  throw new Error(`tx ${txId} not on mirror yet`);
}

export async function transferHbar(op: Operator, to: string, tinybars: bigint, memo: string) {
  const tx = new TransferTransaction()
    .addHbarTransfer(op.id, Hbar.fromTinybars((-tinybars).toString()))
    .addHbarTransfer(to, Hbar.fromTinybars(tinybars.toString()))
    .setTransactionMemo(memo.slice(0, 100));
  const resp = await tx.execute(op.client);
  await resp.getReceipt(op.client);
  return resp.transactionId.toString();
}

/** Private topic when `submitKey` is set; no admin key so it cannot be deleted. */
export async function createTopic(op: Operator, memo: string) {
  const tx = new TopicCreateTransaction().setTopicMemo(memo).setSubmitKey(op.key.publicKey);
  const rc = await (await tx.execute(op.client)).getReceipt(op.client);
  return rc.topicId!.toString();
}

/** Single-chunk publish; returns SDK tx id and topic sequence number. */
export async function publish(op: Operator, topicId: string, text: string) {
  const bytes = new TextEncoder().encode(text);
  if (bytes.length > HCS_MAX_BYTES) throw new Error(`HCS message ${bytes.length} B over ${HCS_MAX_BYTES}`);
  const resp = await new TopicMessageSubmitTransaction().setTopicId(topicId).setMessage(bytes).setMaxChunks(1).execute(op.client);
  const rc = await resp.getReceipt(op.client);
  return { txId: resp.transactionId.toString(), seq: Number(rc.topicSequenceNumber!.toString()) };
}

export type TopicMessage = { consensus_timestamp: string; message: string; payer_account_id: string; sequence_number: number };
export async function topicMessages(topicId: string) {
  const out: TopicMessage[] = [];
  let next: string | null = `/api/v1/topics/${topicId}/messages?order=asc&limit=100`;
  for (let page = 0; next && page < 50; page++) {
    const body: { messages: TopicMessage[]; links: { next: string | null } } | null = await mirror(next);
    if (!body) break;
    out.push(...body.messages);
    next = body.links.next;
  }
  return out;
}

export const hashscanTx = (txId: string) => `https://hashscan.io/testnet/transaction/${toMirrorTxId(txId)}`;
