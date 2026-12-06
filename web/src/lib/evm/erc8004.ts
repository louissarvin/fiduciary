import { Contract, JsonRpcProvider, getAddress } from 'ethers'
import { z } from 'zod'
import { queryOptions } from '@tanstack/react-query'
import { config } from '@/config'
import { HEDERA } from '@/lib/chains'

// ABIs from github.com/erc-8004/erc-8004-contracts (Identity and Reputation registries, upgradeable).
const IDENTITY_ABI = [
  'function ownerOf(uint256 tokenId) view returns (address)',
  'function tokenURI(uint256 tokenId) view returns (string)',
  'function getAgentWallet(uint256 agentId) view returns (address)',
  'function getApproved(uint256 tokenId) view returns (address)',
  'function approve(address to, uint256 tokenId)',
]
const REPUTATION_ABI = [
  'function getClients(uint256 agentId) view returns (address[])',
  'function getSummary(uint256 agentId, address[] clientAddresses, string tag1, string tag2) view returns (uint64 count, int128 summaryValue, uint8 summaryValueDecimals)',
]

export const AGENT_ID = /^(0|[1-9]\d{0,76})$/

let provider: JsonRpcProvider | null = null
export const hederaProvider = () =>
  (provider ??= new JsonRpcProvider(config.hederaRpcUrl, HEDERA.chainId, {
    staticNetwork: true,
  }))

export const identityContract = () =>
  new Contract(HEDERA.identityRegistry, IDENTITY_ABI, hederaProvider())
export const identityInterface = () => identityContract().interface

export type Summary = { count: number; value: number; decimals: number }

/** int128 value with its decimals as a number; display only. */
export const summaryNumber = (value: bigint, decimals: number) =>
  Number(value) / 10 ** decimals

export type AgentChain = {
  agentId: string
  owner: string
  agentWallet: string | null
  tokenURI: string | null
  clients: Array<string>
  summary: Summary | null
  fiduciary: Summary | null
}

const ZERO = /^0x0{40}$/i
const toSummary = (r: readonly [bigint, bigint, bigint]): Summary => ({
  count: Number(r[0]),
  value: summaryNumber(r[1], Number(r[2])),
  decimals: Number(r[2]),
})

/** Registry reads for one agent. Null when the agent id does not exist. */
export async function readAgent(
  agentId: string,
  fiduciaryClient: string | null,
): Promise<AgentChain | null> {
  const id = BigInt(agentId)
  const identity = identityContract()
  const reputation = new Contract(
    HEDERA.reputationRegistry,
    REPUTATION_ABI,
    hederaProvider(),
  )
  let owner: string
  try {
    owner = getAddress(await identity.getFunction('ownerOf')(id))
  } catch {
    return null
  }
  const [wallet, uri, clients] = await Promise.all([
    identity
      .getFunction('getAgentWallet')(id)
      .catch(() => null) as Promise<string | null>,
    identity
      .getFunction('tokenURI')(id)
      .catch(() => null) as Promise<string | null>,
    reputation
      .getFunction('getClients')(id)
      .then((r: ReadonlyArray<string>) => [...r])
      .catch(() => []) as Promise<Array<string>>,
  ])
  const summary = async (who: Array<string>, t1: string, t2: string) =>
    who.length
      ? toSummary(await reputation.getFunction('getSummary')(id, who, t1, t2))
      : null
  const [all, fid] = await Promise.all([
    summary(clients, '', ''),
    fiduciaryClient ? summary([fiduciaryClient], 'audit', 'fiduciary') : null,
  ])
  return {
    agentId,
    owner,
    agentWallet: wallet && !ZERO.test(wallet) ? getAddress(wallet) : null,
    tokenURI: uri,
    clients,
    summary: all,
    fiduciary: fid && fid.count > 0 ? fid : null,
  }
}

export const agentChainQuery = (
  agentId: string,
  fiduciaryClient: string | null,
) =>
  queryOptions({
    queryKey: ['agent-chain', agentId, fiduciaryClient],
    queryFn: () => readAgent(agentId, fiduciaryClient),
    staleTime: 30_000,
    retry: 1,
  })

const Service = z.object({ name: z.string(), endpoint: z.string() })
const Card = z.object({
  name: z.string().optional(),
  description: z.string().optional(),
  services: z.array(z.unknown()).optional(),
})
export type AgentCard = {
  name?: string
  description?: string
  services: Array<{ name: string; endpoint: string }>
}

/** Reads an inline data: JSON agentURI. Remote URIs are never fetched from the browser (privacy), only linked. */
export function decodeDataUri(uri: string | null): AgentCard | null {
  const m = uri && /^data:application\/json(?:;charset=[\w-]+)?(;base64)?,(.*)$/s.exec(uri)
  const body = m ? m.at(2) : undefined
  if (!m || body === undefined || body.length > 64_000) return null
  try {
    const raw = m.at(1)
      ? new TextDecoder().decode(Uint8Array.from(atob(body), (c) => c.charCodeAt(0)))
      : decodeURIComponent(body)
    const card = Card.parse(JSON.parse(raw))
    return {
      name: card.name?.slice(0, 120),
      description: card.description?.slice(0, 600),
      services: (card.services ?? [])
        .flatMap((s) => {
          const x = Service.safeParse(s)
          return x.success ? [{ name: x.data.name.slice(0, 80), endpoint: x.data.endpoint.slice(0, 300) }] : []
        })
        .slice(0, 12),
    }
  } catch {
    return null
  }
}

/** Only https URLs are linkable; anything else is shown as text. */
export const safeHttpsUrl = (u: string | null): string | null => {
  if (!u) return null
  try {
    const x = new URL(u)
    return x.protocol === 'https:' ? x.href : null
  } catch {
    return null
  }
}
