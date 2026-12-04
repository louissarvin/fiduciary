import { PublicKey } from '@hiero-ledger/sdk';
import { env } from '../../config/main-config.ts';
import { fromChunkInfo, longZero } from './ids.ts';

export type MirrorTransfer = { account: string; amount: number; is_approval: boolean };
export type MirrorTokenTransfer = MirrorTransfer & { token_id: string };
export type MirrorTx = {
  transaction_id: string;
  consensus_timestamp: string;
  name: string;
  result: string;
  charged_tx_fee: number;
  memo_base64: string;
  entity_id: string | null;
  parent_consensus_timestamp: string | null;
  nonce: number;
  scheduled: boolean;
  batch_key: unknown;
  transfers: MirrorTransfer[];
  token_transfers: MirrorTokenTransfer[];
  nft_transfers: unknown[];
};
export type MirrorAccount = {
  account: string;
  alias: string | null;
  evm_address: string;
  created_timestamp: string;
  key: { _type: string; key: string } | null;
  max_automatic_token_associations: number;
  balance: { balance: number; timestamp: string; tokens: { token_id: string; balance: number }[] };
  deleted: boolean;
};
export type TopicMessage = {
  consensus_timestamp: string;
  message: string;
  payer_account_id: string;
  sequence_number: number;
  running_hash: string;
  chunk_info: {
    initial_transaction_id: { account_id: string; transaction_valid_start: string; nonce: number; scheduled: boolean };
    number: number;
    total: number;
  } | null;
};

export class MirrorError extends Error {
  constructor(
    readonly status: number,
    readonly path: string,
  ) {
    super(`mirror ${status} ${path}`);
  }
}

// Shared limiter: the testnet mirror throttles bursts.
const MAX_INFLIGHT = 6;
let inflight = 0;
const waiters: (() => void)[] = [];
const acquire = async () => {
  if (inflight < MAX_INFLIGHT) return void inflight++;
  await new Promise<void>((r) => waiters.push(r));
  inflight++;
};
const release = () => {
  inflight--;
  waiters.shift()?.();
};

/** GET a mirror path (`/api/v1/...`). Returns null on 404; retries 429 and 5xx. */
export async function mirror<T>(path: string, attempt = 0): Promise<T | null> {
  await acquire();
  let res: Response;
  try {
    res = await fetch(env.MIRROR_URL + path, { signal: AbortSignal.timeout(10_000) });
  } catch (e) {
    release();
    if (attempt < 3) return backoff(path, attempt);
    throw e;
  }
  release();
  if (res.status === 404) return null;
  if ((res.status === 429 || res.status >= 500) && attempt < 3) return backoff(path, attempt);
  if (!res.ok) throw new MirrorError(res.status, path);
  return (await res.json()) as T;
}

const backoff = async <T>(path: string, attempt: number) => {
  await Bun.sleep(400 * 2 ** attempt);
  return mirror<T>(path, attempt + 1);
};

/** Follows `links.next` until null. Testnet serves time slices, so an empty page is not the end. */
export async function* paginate<K extends string, T>(path: string, key: K, maxPages = 200): AsyncGenerator<T> {
  let next: string | null = path;
  for (let page = 0; next && page < maxPages; page++) {
    const body: ({ links?: { next: string | null } } & Record<K, T[]>) | null = await mirror(next);
    if (!body) return;
    for (const item of body[key] ?? []) yield item;
    next = body.links?.next ?? null;
  }
}

export const getAccount = (id: string) => mirror<MirrorAccount>(`/api/v1/accounts/${encodeURIComponent(id)}`);

export const getTransaction = async (mirrorTxId: string) =>
  (await mirror<{ transactions: MirrorTx[] }>(`/api/v1/transactions/${mirrorTxId}`))?.transactions ?? [];

export async function topicMessages(topicId: string, maxPages = 50): Promise<TopicMessage[]> {
  const out: TopicMessage[] = [];
  for await (const m of paginate<'messages', TopicMessage>(
    `/api/v1/topics/${topicId}/messages?order=asc&limit=100`,
    'messages',
    maxPages,
  ))
    out.push(m);
  return out;
}

export type TopicInfo = { topic_id: string; submit_key: { key: string } | null; admin_key: unknown; memo: string };
export const getTopic = (topicId: string) => mirror<TopicInfo>(`/api/v1/topics/${topicId}`);

export type DecodedMessage = { hcsSeq: number; ts: string; firstChunkTs: string; payer: string; txId: string | null; text: string };

// Rules consensus enforces (INVALID_CHUNK_NUMBER, INVALID_CHUNK_TRANSACTION_ID); a chunk breaking them did not come from consensus.
const validChunk = ({ chunk_info: c, payer_account_id }: TopicMessage) =>
  !c || (Number.isInteger(c.total) && Number.isInteger(c.number) && c.number >= 1 && c.number <= c.total && c.initial_transaction_id?.account_id === payer_account_id);

/**
 * Reassembles chunked messages by initial tx id and decodes them in completion order (seq of each message's last
 * chunk). Duplicate chunk numbers, chunks disagreeing on `total` and invalid chunks are dropped; chunks of groups
 * still incomplete come back in `pending`, so a paged reader can prepend them to the next page.
 */
export function decodeTopic(msgs: TopicMessage[]): { messages: DecodedMessage[]; incomplete: number; pending: TopicMessage[] } {
  const groups = new Map<string, TopicMessage[]>();
  const done = new Set<string>();
  const messages: DecodedMessage[] = [];
  for (const m of [...msgs].sort((a, b) => a.sequence_number - b.sequence_number)) {
    if (!validChunk(m)) continue;
    const total = m.chunk_info?.total ?? 1;
    const txId = fromChunkInfo(m.chunk_info);
    if (total === 1) {
      const ts = m.consensus_timestamp;
      messages.push({ hcsSeq: m.sequence_number, ts, firstChunkTs: ts, payer: m.payer_account_id, txId, text: b64(m.message) });
      continue;
    }
    if (!txId || done.has(txId)) continue;
    const g = groups.get(txId) ?? [];
    if (g.some((c) => c.chunk_info!.number === m.chunk_info!.number || c.chunk_info!.total !== total)) continue;
    g.push(m);
    groups.set(txId, g);
    if (g.length < total) continue;
    g.sort((a, b) => a.chunk_info!.number - b.chunk_info!.number);
    const first = g[0]!;
    const text = Buffer.concat(g.map((c) => Buffer.from(c.message, 'base64'))).toString('utf8');
    // The message exists in full only once its last chunk reaches consensus; `m` is that chunk since input is in seq order.
    messages.push({ hcsSeq: first.sequence_number, ts: m.consensus_timestamp, firstChunkTs: first.consensus_timestamp, payer: first.payer_account_id, txId, text });
    groups.delete(txId);
    done.add(txId);
  }
  return { messages, incomplete: groups.size, pending: [...groups.values()].flat() };
}
const b64 = (s: string) => Buffer.from(s, 'base64').toString('utf8');

export type ExchangeRate = { current_rate: { cent_equivalent: number; hbar_equivalent: number; expiration_time: number } };
let rateCache: { value: ExchangeRate; until: number } | null = null;
export async function exchangeRate(): Promise<ExchangeRate> {
  if (rateCache && Date.now() / 1000 < rateCache.until) return rateCache.value;
  const r = await mirror<ExchangeRate>('/api/v1/network/exchangerate');
  if (!r) throw new MirrorError(404, '/network/exchangerate');
  rateCache = { value: r, until: Math.min(r.current_rate.expiration_time, Date.now() / 1000 + 600) };
  return r;
}

export type CryptoAllowance = { owner: string; spender: string; amount: number; amount_granted: number };
export const cryptoAllowances = async (owner: string, spender: string) =>
  (await mirror<{ allowances: CryptoAllowance[] }>(`/api/v1/accounts/${owner}/allowances/crypto?spender.id=${spender}`))
    ?.allowances ?? [];

export type TokenAllowance = CryptoAllowance & { token_id: string };
export const tokenAllowances = async (owner: string, spender: string, tokenId: string) =>
  (
    await mirror<{ allowances: TokenAllowance[] }>(
      `/api/v1/accounts/${owner}/allowances/tokens?spender.id=${spender}&token.id=${tokenId}`,
    )
  )?.allowances ?? [];

export const tokenBalance = async (account: string, tokenId: string): Promise<bigint> => {
  const r = await mirror<{ tokens: { balance: number }[] }>(`/api/v1/accounts/${account}/tokens?token.id=${tokenId}`);
  return BigInt(r?.tokens[0]?.balance ?? 0);
};

/** Resolves an EVM address (alias or long-zero) to an account id. */
export const accountByEvm = async (evm: string) => (await getAccount(evm.toLowerCase()))?.account ?? null;

/** Every EVM address that resolves to the account: mirror alias, long-zero form, ECDSA key address. */
export function accountEvmAddresses(a: Pick<MirrorAccount, 'account' | 'evm_address' | 'key'>): Set<string> {
  const out = new Set<string>([longZero(a.account)]);
  if (a.evm_address) out.add(a.evm_address.toLowerCase());
  if (a.key?._type === 'ECDSA_SECP256K1') {
    try {
      out.add(`0x${PublicKey.fromStringECDSA(a.key.key).toEvmAddress()}`.toLowerCase());
    } catch {
      // malformed key on the mirror: the other forms still apply
    }
  }
  return out;
}
