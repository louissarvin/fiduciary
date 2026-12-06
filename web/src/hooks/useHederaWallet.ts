import { useCallback, useEffect, useSyncExternalStore } from 'react'
import { config } from '@/config'

type State = { account: string | null; busy: boolean; error: string | null }

const wallet = () => import('@/lib/hedera/wallet.client')
const INITIAL: State = { account: null, busy: false, error: null }

let state = INITIAL
let restoring = false
const listeners = new Set<() => void>()
const set = (next: Partial<State>) => {
  state = { ...state, ...next }
  listeners.forEach((l) => l())
}
const subscribe = (l: () => void) => {
  listeners.add(l)
  return () => listeners.delete(l)
}

export const walletError = (e: unknown) => {
  const m = e instanceof Error ? e.message : ''
  if (/reject|denied|cancel/i.test(m))
    return 'The request was declined in your wallet.'
  if (/expired|timeout/i.test(m))
    return 'The wallet did not answer in time. Try again.'
  return m
    ? `The wallet could not complete the request: ${m}`
    : 'The wallet could not complete the request.'
}

/** Shared HashPack connection (WalletConnect). Safe to call from many components. */
export function useHederaWallet() {
  const s = useSyncExternalStore(
    subscribe,
    () => state,
    () => INITIAL,
  )
  const projectId = config.walletConnectProjectId

  useEffect(() => {
    if (!projectId || restoring || state.account) return
    restoring = true
    wallet()
      .then((w) => w.restore(projectId))
      .then((account) => set({ account }))
      .catch(() => undefined)
      .finally(() => {
        restoring = false
      })
  }, [projectId])

  const connect = useCallback(async () => {
    if (!projectId) return
    set({ busy: true, error: null })
    try {
      set({ account: await (await wallet()).connect(projectId) })
    } catch (e) {
      set({ error: walletError(e) })
    } finally {
      set({ busy: false })
    }
  }, [projectId])

  const disconnect = useCallback(async () => {
    if (!projectId) return
    set({ busy: true, error: null })
    try {
      await (await wallet()).disconnect(projectId)
      set({ account: null })
    } catch (e) {
      set({ error: walletError(e) })
    } finally {
      set({ busy: false })
    }
  }, [projectId])

  return {
    ...s,
    configured: !!projectId,
    projectId,
    connect,
    disconnect,
    wallet,
  }
}
