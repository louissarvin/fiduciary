import { useCallback, useEffect, useState } from 'react'
import { z } from 'zod'
import { BrowserProvider  } from 'ethers'
import type {Eip1193Provider} from 'ethers';
import { SEPOLIA } from '@/lib/chains'

type Injected = Eip1193Provider & {
  on?: (e: string, f: (...a: Array<unknown>) => void) => void
  removeListener?: (e: string, f: (...a: Array<unknown>) => void) => void
}

const injected = () =>
  typeof window === 'undefined'
    ? undefined
    : (window as { ethereum?: Injected }).ethereum

/** Injected EVM wallet (MetaMask, Rabby). Account and chain follow the wallet. */
export function useEvmWallet() {
  const [account, setAccount] = useState<string | null>(null)
  const [chainId, setChainId] = useState<number | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [available, setAvailable] = useState(false)

  useEffect(() => {
    const eth = injected()
    setAvailable(!!eth)
    if (!eth) return
    const read = async () => {
      const accounts = (await eth.request({
        method: 'eth_accounts',
      })) as Array<string>
      setAccount(accounts[0] ?? null)
      setChainId(
        Number(
          BigInt((await eth.request({ method: 'eth_chainId' })) as string),
        ),
      )
    }
    void read().catch(() => undefined)
    const onChange = () => void read().catch(() => undefined)
    eth.on?.('accountsChanged', onChange)
    eth.on?.('chainChanged', onChange)
    return () => {
      eth.removeListener?.('accountsChanged', onChange)
      eth.removeListener?.('chainChanged', onChange)
    }
  }, [])

  const connect = useCallback(async () => {
    const eth = injected()
    if (!eth) return
    setError(null)
    try {
      const accounts = (await eth.request({
        method: 'eth_requestAccounts',
      })) as Array<string>
      setAccount(accounts[0] ?? null)
      setChainId(
        Number(
          BigInt((await eth.request({ method: 'eth_chainId' })) as string),
        ),
      )
    } catch (e) {
      setError(evmError(e))
    }
  }, [])

  const switchToSepolia = useCallback(async () => {
    const eth = injected()
    if (!eth) return
    try {
      await eth.request({
        method: 'wallet_switchEthereumChain',
        params: [{ chainId: `0x${SEPOLIA.chainId.toString(16)}` }],
      })
    } catch (e) {
      setError(evmError(e))
    }
  }, [])

  const signer = useCallback(async () => {
    const eth = injected()
    if (!eth) throw new Error('No injected wallet found.')
    return new BrowserProvider(eth).getSigner()
  }, [])

  return {
    available,
    account,
    chainId,
    error,
    connect,
    switchToSepolia,
    signer,
  }
}

const WalletError = z.object({
  code: z.union([z.string(), z.number()]).optional(),
  shortMessage: z.string().optional(),
  message: z.string().optional(),
})

export function evmError(e: unknown): string {
  const err = WalletError.safeParse(e)
  if (!err.success) return 'The wallet could not complete the request.'
  const { code, shortMessage, message } = err.data
  if (code === 4001 || code === 'ACTION_REJECTED')
    return 'The request was declined in your wallet.'
  return (
    shortMessage ??
    message?.slice(0, 200) ??
    'The wallet could not complete the request.'
  )
}
