import { BaseError, ContractFunctionRevertedError, formatUnits, zeroAddress, type Address } from 'viem';
import { auditorEvmAccount } from '../../lib/evm/clients.ts';
import { getAgentWallet, ownerOf, reputationSummary, tokenUri } from '../../lib/evm/erc8004.ts';
import { accountByEvm } from '../../lib/hedera/mirror.ts';
import { AGENT_REGISTRY } from '../discovery/identity.ts';

export type AgentReads = {
  ownerOf: (id: bigint) => Promise<Address>;
  agentWallet: (id: bigint) => Promise<Address>;
  tokenUri: (id: bigint) => Promise<string>;
  summary: (id: bigint, client: Address) => Promise<readonly [bigint, bigint, number]>;
  accountOf: (evm: Address) => Promise<string | null>;
};

export const chainReads: AgentReads = {
  ownerOf,
  agentWallet: getAgentWallet,
  tokenUri,
  summary: (id, client) => reputationSummary(id, [client]),
  accountOf: accountByEvm,
};

const MAX_URI = 2048;
const MAX_DATA_BYTES = 64 * 1024;

export const isRevert = (e: unknown) => e instanceof BaseError && e.walk((x) => x instanceof ContractFunctionRevertedError) instanceof ContractFunctionRevertedError;

/** Parses a `data:application/json` agentURI; anything else (https, ipfs) is left for the client to fetch. */
export function decodeDataUri(uri: string): unknown {
  if (uri.length > MAX_DATA_BYTES * 2) return null;
  const m = /^data:application\/json(?:;charset=utf-8)?(;base64)?,(.*)$/is.exec(uri);
  if (!m) return null;
  try {
    const raw = m[1] ? Buffer.from(m[2]!, 'base64') : Buffer.from(decodeURIComponent(m[2]!), 'utf8');
    return raw.length > MAX_DATA_BYTES ? null : JSON.parse(raw.toString('utf8'));
  } catch {
    return null;
  }
}

const str = (v: unknown, max: number) => (typeof v === 'string' && v.length <= max ? v : null);
const obj = (v: unknown): Record<string, unknown> | null => (v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : null);
const list = (v: unknown, max: number) => (Array.isArray(v) ? v.slice(0, max) : []);

/** Known registration-v1 fields only, length-capped. Values are owner-controlled: clients must still escape them. */
export function projectRegistration(v: unknown) {
  const r = obj(v);
  if (!r) return null;
  const image = str(r.image, MAX_URI);
  return {
    type: str(r.type, 200),
    name: str(r.name, 200),
    description: str(r.description, 4000),
    image: image && /^(https|ipfs):\/\//i.test(image) ? image : null,
    services: list(r.services, 32).flatMap((s) => {
      const o = obj(s);
      return o ? [{ name: str(o.name, 100), endpoint: str(o.endpoint, MAX_URI), version: str(o.version, 50) }] : [];
    }),
    x402Support: typeof r.x402Support === 'boolean' ? r.x402Support : null,
    active: typeof r.active === 'boolean' ? r.active : null,
    registrations: list(r.registrations, 16).flatMap((x) => {
      const o = obj(x);
      const id = o && (typeof o.agentId === 'number' && Number.isSafeInteger(o.agentId) ? String(o.agentId) : str(o.agentId, 78));
      return o ? [{ agentId: id, agentRegistry: str(o.agentRegistry, 200) }] : [];
    }),
    supportedTrust: list(r.supportedTrust, 16).filter((t): t is string => typeof t === 'string' && t.length <= 50),
  };
}

const evmRef = async (evm: Address, reads: AgentReads) => ({ evm: evm.toLowerCase(), account: await reads.accountOf(evm).catch(() => null) });

/** Identity and Fiduciary's reputation summary for one agent; null when the token does not exist. */
export async function loadAgent(agentId: bigint, reads: AgentReads = chainReads, client: Address = auditorEvmAccount.address) {
  let owner: Address;
  try {
    owner = await reads.ownerOf(agentId);
  } catch (e) {
    if (isRevert(e)) return null;
    throw e;
  }
  // Optional reads degrade to null; only ownerOf decides existence.
  const [wallet, uri, summary] = await Promise.all([
    reads.agentWallet(agentId).catch(() => null),
    reads.tokenUri(agentId).catch(() => null),
    reads.summary(agentId, client).catch(() => null),
  ]);
  const isData = !!uri && /^data:/i.test(uri);
  const [ownerRef, walletRef] = await Promise.all([evmRef(owner, reads), wallet && wallet !== zeroAddress ? evmRef(wallet, reads) : null]);
  return {
    agentId: agentId.toString(),
    registry: AGENT_REGISTRY,
    owner: ownerRef,
    agentWallet: walletRef,
    agentUri: uri && !isData && uri.length <= MAX_URI ? uri : null,
    registrationSource: !uri ? ('none' as const) : isData ? ('data-uri' as const) : ('external' as const),
    registration: isData ? projectRegistration(decodeDataUri(uri)) : null,
    reputation: summary && {
      client: client.toLowerCase(),
      count: summary[0].toString(),
      summaryValue: summary[1].toString(),
      summaryValueDecimals: summary[2],
      average: summary[0] === 0n ? null : formatUnits(summary[1], summary[2]),
    },
    readAt: new Date().toISOString(),
  };
}

export type AgentView = NonNullable<Awaited<ReturnType<typeof loadAgent>>>;
