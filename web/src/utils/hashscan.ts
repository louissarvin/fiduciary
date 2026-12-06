import { config } from '@/config'

const HEDERA_ID = /^0\.0\.\d{1,19}$/
const HEDERA_TX = /^(0\.0\.\d{1,19})[@-](\d{1,10})[.-](\d{9})(\?scheduled)?$/
const EVM_HASH = /^0x[0-9a-fA-F]{64}$/
const CONSENSUS_TS = /^\d{1,10}\.\d{9}$/

export const isHederaId = (v: string) => HEDERA_ID.test(v)

/** Accepts SDK form (a@s.n) or mirror form (a-s-n); returns the mirror form or null. */
export function normalizeTxId(id: string): string | null {
  if (EVM_HASH.test(id)) return id
  const m = HEDERA_TX.exec(id)
  return m ? `${m[1]}-${m[2]}-${m[3]}` : null
}

const at = (kind: string, id: string) => `${config.hashscanBase}/${kind}/${id}`

export const hashscan = {
  account: (id: string) => (HEDERA_ID.test(id) ? at('account', id) : null),
  topic: (id: string) => (HEDERA_ID.test(id) ? at('topic', id) : null),
  token: (id: string) => (HEDERA_ID.test(id) ? at('token', id) : null),
  /**
   * HashScan has no page per topic message. Link the transaction that posted it (tx id or consensus
   * timestamp), whose Message tab shows the content; without one, the topic page.
   */
  message: (topic: string, ref?: string | null) => {
    if (ref && CONSENSUS_TS.test(ref)) return at('transaction', ref)
    const n = ref ? normalizeTxId(ref) : null
    if (n) return at('transaction', n)
    return HEDERA_ID.test(topic) ? at('topic', topic) : null
  },
  /** By consensus timestamp: the only form HashScan opens for a HIP-551 batch, whose id it shares with its inners. */
  consensus: (ts: string) =>
    CONSENSUS_TS.test(ts) ? at('transaction', ts) : null,
  tx: (id: string) => {
    const n = normalizeTxId(id)
    return n ? at('transaction', n) : null
  },
  evm: (a: string) => (/^0x[0-9a-fA-F]{40}$/.test(a) ? at('account', a) : null),
  contract: (id: string) => (HEDERA_ID.test(id) ? at('contract', id) : null),
  sepoliaTx: (hash: string) =>
    EVM_HASH.test(hash) ? `${config.sepoliaScanBase}/tx/${hash}` : null,
  sepoliaAddress: (a: string) =>
    /^0x[0-9a-fA-F]{40}$/.test(a)
      ? `${config.sepoliaScanBase}/address/${a}`
      : null,
}

/** Backend-supplied links are only trusted when they point at HashScan testnet. */
export function safeHashscanUrl(url: string | null | undefined): string | null {
  if (!url) return null
  try {
    const u = new URL(url)
    return u.protocol === 'https:' &&
      u.origin === 'https://hashscan.io' &&
      u.pathname.startsWith('/testnet/')
      ? u.href
      : null
  } catch {
    return null
  }
}
