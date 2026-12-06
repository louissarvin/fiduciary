import { z } from 'zod'
import { config } from '@/config'
import { HEDERA_ID } from '@/lib/chains'

export class MirrorError extends Error {
  constructor(
    message: string,
    readonly status: number,
  ) {
    super(message)
  }
}

async function mirrorGet<T>(
  path: string,
  schema: z.ZodType<T>,
  signal?: AbortSignal,
): Promise<T> {
  let res: Response
  try {
    res = await fetch(new URL(path, config.mirrorUrl), { signal })
  } catch (e) {
    if (e instanceof DOMException && e.name === 'AbortError') throw e
    throw new MirrorError('The Hedera mirror node is not reachable.', 0)
  }
  if (!res.ok)
    throw new MirrorError(`Mirror node returned ${res.status}.`, res.status)
  const data = schema.safeParse(await res.json().catch(() => null))
  if (!data.success)
    throw new MirrorError('Unexpected mirror node response.', res.status)
  return data.data
}

const seg = encodeURIComponent
const assertId = (id: string) => {
  if (!HEDERA_ID.test(id))
    throw new MirrorError(`Invalid Hedera id ${id}.`, 400)
  return id
}

const Rate = z.object({
  cent_equivalent: z.number(),
  hbar_equivalent: z.number(),
})
const ExchangeRate = z.object({
  current_rate: Rate,
  next_rate: Rate.optional(),
})
export const exchangeRate = (signal?: AbortSignal) =>
  mirrorGet('/api/v1/network/exchangerate', ExchangeRate, signal)

const Account = z.object({
  account: z.string(),
  evm_address: z.string().nullish(),
  balance: z.object({ balance: z.number() }).nullish(),
  max_automatic_token_associations: z.number().nullish(),
})
export type MirrorAccount = z.infer<typeof Account>
export const getAccount = (id: string, signal?: AbortSignal) =>
  mirrorGet(
    `/api/v1/accounts/${seg(assertId(id))}?transactions=false`,
    Account,
    signal,
  )

const HbarAllowances = z.object({
  allowances: z.array(
    z.object({
      spender: z.string(),
      amount_granted: z.number().or(z.string()),
      amount: z.number().or(z.string()),
    }),
  ),
})
export const hbarAllowance = async (
  owner: string,
  spender: string,
  signal?: AbortSignal,
) => {
  const r = await mirrorGet(
    `/api/v1/accounts/${seg(assertId(owner))}/allowances/crypto?spender.id=${seg(assertId(spender))}`,
    HbarAllowances,
    signal,
  )
  return BigInt(r.allowances[0]?.amount ?? 0)
}

const TokenAllowances = z.object({
  allowances: z.array(
    z.object({
      spender: z.string(),
      token_id: z.string(),
      amount: z.number().or(z.string()),
    }),
  ),
})
export const tokenAllowance = async (
  owner: string,
  spender: string,
  token: string,
  signal?: AbortSignal,
) => {
  const r = await mirrorGet(
    `/api/v1/accounts/${seg(assertId(owner))}/allowances/tokens?spender.id=${seg(assertId(spender))}&token.id=${seg(assertId(token))}`,
    TokenAllowances,
    signal,
  )
  return BigInt(r.allowances[0]?.amount ?? 0)
}

const TokenBalances = z.object({
  tokens: z.array(z.object({ balance: z.number().or(z.string()) })),
})
/** Token balance in atomic units; 0 when the account is not associated. */
export const tokenBalance = async (
  account: string,
  token: string,
  signal?: AbortSignal,
) => {
  const r = await mirrorGet(
    `/api/v1/accounts/${seg(assertId(account))}/tokens?token.id=${seg(assertId(token))}`,
    TokenBalances,
    signal,
  )
  return BigInt(r.tokens[0]?.balance ?? 0)
}

const Contract = z.object({ contract_id: z.string() })
export const contractIdByEvm = (evm: string, signal?: AbortSignal) =>
  mirrorGet(`/api/v1/contracts/${seg(evm)}`, Contract, signal).then(
    (c) => c.contract_id,
  )

const Tx = z.object({
  transactions: z.array(
    z.object({
      transaction_id: z.string(),
      result: z.string(),
      name: z.string().nullish(),
      consensus_timestamp: z.string(),
    }),
  ),
})
/** Mirror-form id (a-s-n). Null until the mirror has the transaction. */
export async function transactionResult(
  mirrorTxId: string,
  signal?: AbortSignal,
) {
  try {
    const r = await mirrorGet(
      `/api/v1/transactions/${seg(mirrorTxId)}`,
      Tx,
      signal,
    )
    return r.transactions[0] ?? null
  } catch (e) {
    if (e instanceof MirrorError && e.status === 404) return null
    throw e
  }
}

const TopicMessages = z.object({
  messages: z.array(
    z.object({
      sequence_number: z.number(),
      consensus_timestamp: z.string(),
      message: z.string(),
      payer_account_id: z.string().nullish(),
      chunk_info: z.object({ number: z.number(), total: z.number() }).nullish(),
    }),
  ),
})
export type RawTopicMessage = z.infer<typeof TopicMessages>['messages'][number]

export const topicMessages = (
  topicId: string,
  opts: { limit?: number; order?: 'asc' | 'desc'; after?: number } = {},
  signal?: AbortSignal,
) => {
  const q = new URLSearchParams({
    limit: String(Math.min(opts.limit ?? 25, 100)),
    order: opts.order ?? 'desc',
  })
  if (opts.after !== undefined) q.set('sequencenumber', `gt:${opts.after}`)
  return mirrorGet(
    `/api/v1/topics/${seg(assertId(topicId))}/messages?${q}`,
    TopicMessages,
    signal,
  ).then((r) => r.messages)
}

const Topic = z.object({
  topic_id: z.string(),
  submit_key: z.unknown().nullish(),
})
export const getTopic = (id: string, signal?: AbortSignal) =>
  mirrorGet(`/api/v1/topics/${seg(assertId(id))}`, Topic, signal)

/** Hedera account id for an EVM address, or null if the mirror does not know it. */
export async function accountIdByEvm(
  evm: string,
  signal?: AbortSignal,
): Promise<string | null> {
  if (!/^0x[0-9a-fA-F]{40}$/.test(evm))
    throw new MirrorError('Invalid EVM address.', 400)
  try {
    return (
      await mirrorGet(
        `/api/v1/accounts/${seg(evm)}?transactions=false`,
        Account,
        signal,
      )
    ).account
  } catch (e) {
    if (e instanceof MirrorError && e.status === 404) return null
    throw e
  }
}
