import { PublicKey } from '@hiero-ledger/sdk';
import { IDENTITY_REGISTRY, MIRROR_TX_ID, SDK_TX_ID, USDC } from './config.ts';
import { sleep } from './units.ts';
import type { FetchLike } from './x402.ts';

export type MirrorAccount = {
  account: string;
  evm_address: string | null;
  key: { _type: string; key: string } | null;
  balance: { balance: number; tokens: { token_id: string; balance: number }[] };
  deleted?: boolean;
};
type Rate = { cent_equivalent: number; hbar_equivalent: number; expiration_time: number };
export type ExchangeRate = { current_rate: Rate; next_rate: Rate };
export type TopicMessage = {
  consensus_timestamp: string;
  message: string;
  payer_account_id: string;
  sequence_number: number;
  chunk_info?: { total?: number } | null;
};

/** "0.0.1@2.3" -> "0.0.1-2-000000003" (mirror and HashScan form); null if not a tx id. */
export function toMirrorTxId(id: string): string | null {
  const s = SDK_TX_ID.exec(id);
  if (s) return `${s[1]}-${s[2]}-${s[3]!.padStart(9, '0')}`;
  return MIRROR_TX_ID.test(id) ? id : null;
}

export const hashscan = {
  tx: (id: string) => `https://hashscan.io/testnet/transaction/${toMirrorTxId(id) ?? encodeURIComponent(id)}`,
  account: (id: string) => `https://hashscan.io/testnet/account/${id}`,
  topic: (id: string) => `https://hashscan.io/testnet/topic/${id}`,
};

const longZero = (id: string) => `0x${BigInt(id.split('.')[2]!).toString(16).padStart(40, '0')}`;

/** Every EVM address that resolves to the account: mirror alias, long-zero form, ECDSA key address. */
export function evmAddressesOf(a: MirrorAccount): Set<string> {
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

/** Address an ERC-721 approve must name so msg.sender matches: the ECDSA key address, else the mirror alias. */
export function primaryEvmAddress(a: MirrorAccount): string {
  if (a.key?._type === 'ECDSA_SECP256K1') return `0x${PublicKey.fromStringECDSA(a.key.key).toEvmAddress()}`.toLowerCase();
  return (a.evm_address ?? longZero(a.account)).toLowerCase();
}

// Selectors from keccak256 of the signatures (viem toFunctionSelector / toEventSelector).
export const SELECTOR = { approve: '095ea7b3', ownerOf: '6352211e', getApproved: '081812fc', getAgentWallet: '00339509' } as const;
export const REGISTERED_TOPIC0 = '0xca52e62c367d81bb2e328eb795f7c7ba24afb478408a26c0e201d155c449bc4a';

const word = (v: bigint) => v.toString(16).padStart(64, '0');
const addressWord = (a: string) => {
  if (!/^0x[0-9a-fA-F]{40}$/.test(a)) throw new Error(`invalid EVM address ${a}`);
  return a.slice(2).toLowerCase().padStart(64, '0');
};
export const encodeApprove = (to: string, tokenId: bigint) => `0x${SELECTOR.approve}${addressWord(to)}${word(tokenId)}`;
const encodeUintCall = (sel: string, v: bigint) => `0x${sel}${word(v)}`;
const decodeAddress = (hex: string) => (/^0x[0-9a-fA-F]{64}$/.test(hex) ? `0x${hex.slice(26)}`.toLowerCase() : null);

const RETRY_STATUS = new Set([429, 500, 502, 503, 504]);

export class Mirror {
  constructor(
    readonly base: string,
    private readonly fetchImpl: FetchLike = (i, init) => fetch(i, init),
  ) {}

  /** JSON or null on 404/400 (mirror answers 400 for contract reverts). Retries rate limits and 5xx. */
  async get<T>(path: string, init?: RequestInit): Promise<T | null> {
    for (let attempt = 1; ; attempt++) {
      const r = await this.fetchImpl(`${this.base}${path}`, { ...init, signal: AbortSignal.timeout(15_000) });
      if (r.ok) return (await r.json()) as T;
      if (r.status === 404 || r.status === 400) return null;
      if (!RETRY_STATUS.has(r.status) || attempt >= 3) throw new Error(`mirror ${r.status} for ${path.split('?')[0]}`);
      await sleep(500 * attempt);
    }
  }

  account = (idOrEvm: string) => this.get<MirrorAccount>(`/accounts/${encodeURIComponent(idOrEvm.toLowerCase())}`);
  exchangeRate = () => this.get<ExchangeRate>('/network/exchangerate');
  topic = (id: string) => this.get<{ topic_id: string; submit_key: unknown; deleted?: boolean }>(`/topics/${id}`);

  async tokenBalance(account: string, token: string): Promise<bigint> {
    const r = await this.get<{ tokens: { token_id: string; balance: number }[] }>(`/accounts/${account}/tokens?token.id=${token}&limit=1`);
    return BigInt(r?.tokens.find((t) => t.token_id === token)?.balance ?? 0);
  }

  async hbarAllowance(owner: string, spender: string): Promise<bigint> {
    const r = await this.get<{ allowances: { spender: string; amount: number }[] }>(`/accounts/${owner}/allowances/crypto?spender.id=${spender}&limit=1`);
    return BigInt(r?.allowances.find((a) => a.spender === spender)?.amount ?? 0);
  }

  async usdcAllowance(owner: string, spender: string): Promise<bigint> {
    const r = await this.get<{ allowances: { spender: string; token_id: string; amount: number }[] }>(
      `/accounts/${owner}/allowances/tokens?spender.id=${spender}&token.id=${USDC}&limit=1`,
    );
    return BigInt(r?.allowances.find((a) => a.spender === spender && a.token_id === USDC)?.amount ?? 0);
  }

  private async call(data: string): Promise<string | null> {
    const r = await this.get<{ result: string }>('/contracts/call', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ to: IDENTITY_REGISTRY.evm, data, block: 'latest' }),
    });
    return r?.result ?? null;
  }

  /** ERC-8004 identity reads; null when the token does not exist (the call reverts). */
  async identity(agentId: bigint) {
    const [owner, approved, wallet] = await Promise.all([
      this.call(encodeUintCall(SELECTOR.ownerOf, agentId)),
      this.call(encodeUintCall(SELECTOR.getApproved, agentId)),
      this.call(encodeUintCall(SELECTOR.getAgentWallet, agentId)),
    ]);
    const o = owner && decodeAddress(owner);
    if (!o) return null;
    return { owner: o, approved: (approved && decodeAddress(approved)) ?? null, wallet: (wallet && decodeAddress(wallet)) ?? null };
  }

  /** Mirror log search needs a range of at most 7 days, so only recent registrations are found. */
  async recentAgentId(ownerEvm: string): Promise<bigint | null> {
    const now = Math.floor(Date.now() / 1000);
    const owner = `0x${ownerEvm.slice(2).toLowerCase().padStart(64, '0')}`;
    const r = await this.get<{ logs: { topics: string[] }[] }>(
      `/contracts/${IDENTITY_REGISTRY.id}/results/logs?topic0=${REGISTERED_TOPIC0}&topic2=${owner}` +
        `&timestamp=gte:${now - 7 * 86_400 + 60}&timestamp=lte:${now}&order=desc&limit=1`,
    );
    const t = r?.logs[0]?.topics[1];
    return t ? BigInt(t) : null;
  }

  async txVisible(txId: string): Promise<boolean> {
    const id = toMirrorTxId(txId);
    if (!id) return false;
    const r = await this.get<{ transactions: { result: string }[] }>(`/transactions/${id}`);
    return Boolean(r?.transactions.length);
  }

  /** Newest-first scan of a bounded number of pages for an owner-paid ENROLL consent. */
  async findEnrollConsent(topicId: string, ownerAccount: string, agent: string, agentId: string, maxPages = 5): Promise<TopicMessage | null> {
    let path: string | null = `/topics/${topicId}/messages?order=desc&limit=100`;
    for (let page = 0; path && page < maxPages; page++) {
      const r: { messages: TopicMessage[]; links?: { next: string | null } } | null = await this.get(path);
      if (!r) return null;
      for (const m of r.messages) {
        if (m.payer_account_id !== ownerAccount || (m.chunk_info?.total ?? 1) !== 1) continue;
        if (isEnrollConsent(m.message, agent, agentId)) return m;
      }
      path = r.links?.next ? r.links.next.replace(/^\/api\/v1/, '') : null;
    }
    return null;
  }
}

export const enrollConsentBody = (agent: string, agentId: string) => ({ t: 'CONSENT', decision: 'ENROLL', agent, agentId, approve: true });

function isEnrollConsent(b64: string, agent: string, agentId: string): boolean {
  try {
    const b = JSON.parse(Buffer.from(b64, 'base64').toString('utf8')) as Record<string, unknown>;
    return b.decision === 'ENROLL' && b.approve === true && (b.agent ?? b.account) === agent && String(b.agentId) === agentId;
  } catch {
    return false;
  }
}
