import { useState } from 'react'
import { useQuery } from '@tanstack/react-query'
import { Contract } from 'ethers'
import { Button } from '@heroui/button'
import { Input } from '@heroui/input'
import type { PlannedTx } from '@/lib/evm/bid'
import ChainLink from '@/components/elements/ChainLink'
import Frame from '@/components/elements/Frame'
import { inputClass } from '@/components/wallet/fields'
import { useEvmWallet } from '@/hooks/useEvmWallet'
import { SEPOLIA } from '@/lib/chains'
import { buildBidPlan, explainRevert } from '@/lib/evm/bid'
import { ERC20_ABI, chainAuctionQuery, providerFor } from '@/lib/evm/cca'
import {
  PROBLEM_TEXT,
  atomicToQ96,
  checkBid,
  q96ToAtomic,
} from '@/lib/evm/ccaMath'
import { fromAtomic, toAtomic } from '@/lib/units'
import { hashscan } from '@/utils/hashscan'

/** Bidding with an injected wallet on Sepolia. Hedera auctions are read-only here. */
export default function BidPanel({
  chainId,
  auction,
}: {
  chainId: number
  auction: string
}) {
  const evm = useEvmWallet()
  const chainQ = useQuery(chainAuctionQuery(chainId, auction))
  const c = chainQ.data
  const [amount, setAmount] = useState('')
  const [maxPrice, setMaxPrice] = useState('')
  const [problems, setProblems] = useState<Array<string>>([])
  const [plan, setPlan] = useState<Array<PlannedTx> | null>(null)
  const [index, setIndex] = useState(0)
  const [hashes, setHashes] = useState<Array<string>>([])
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)

  if (chainId !== SEPOLIA.chainId)
    return (
      <Frame className="p-6 sm:p-8">
        <h2 className="label">Bid</h2>
        <p className="mt-4 max-w-xl text-sm text-muted">
          This auction runs on Hedera testnet, so it is read-only here. Bidding
          needs an EVM transaction signed by a wallet that supports Hedera EVM
          accounts; HashPack does not document that path for this app yet. Bids
          can be placed with the Fiduciary scripts.
        </p>
      </Frame>
    )

  const reset = () => {
    setPlan(null)
    setIndex(0)
    setHashes([])
    setProblems([])
    setError(null)
  }

  const prepare = async () => {
    if (!c || !evm.account) return
    reset()
    const amt = toAtomic(amount, c.currency.decimals)
    const px = toAtomic(maxPrice, c.currency.decimals)
    if (!amt || !px) {
      setProblems([
        `Enter an amount and a maximum price in ${c.currency.symbol}.`,
      ])
      return
    }
    setBusy(true)
    try {
      const balance = (await new Contract(
        c.currency.address,
        ERC20_ABI,
        providerFor(chainId),
      ).getFunction('balanceOf')(evm.account)) as bigint
      const maxPriceQ96 = atomicToQ96(BigInt(px), c.tick)
      const found = checkBid({
        amount: BigInt(amt),
        maxPriceQ96,
        clearingQ96: c.clearingQ96,
        minBid: c.minBid,
        balance,
        head: c.head,
        startBlock: c.startBlock,
        endBlock: c.endBlock,
      })
      if (found.length) {
        setProblems(found.map((p) => PROBLEM_TEXT[p]))
        return
      }
      setPlan(
        await buildBidPlan({
          chainId,
          auction,
          owner: evm.account,
          chain: c,
          amount: BigInt(amt),
          maxPriceQ96,
        }),
      )
    } catch (e) {
      setError(explainRevert(e))
    } finally {
      setBusy(false)
    }
  }

  const sendStep = async () => {
    if (!plan) return
    setBusy(true)
    setError(null)
    try {
      const { hash } = await plan[index].send(await evm.signer())
      setHashes((h) => [...h, hash])
      setIndex((i) => i + 1)
    } catch (e) {
      setError(explainRevert(e))
    } finally {
      setBusy(false)
    }
  }

  const wrongChain = evm.chainId !== null && evm.chainId !== SEPOLIA.chainId
  const snapped =
    c && toAtomic(maxPrice, c.currency.decimals)
      ? fromAtomic(
          q96ToAtomic(
            atomicToQ96(
              BigInt(toAtomic(maxPrice, c.currency.decimals)!),
              c.tick,
            ),
          ),
          c.currency.decimals,
        )
      : null

  return (
    <Frame className="p-6 sm:p-8">
      <h2 className="label">Bid from your wallet</h2>
      {!evm.available && (
        <p className="mt-4 text-sm text-muted">
          No injected wallet found. Install MetaMask or Rabby to bid.
        </p>
      )}
      {evm.available && !evm.account && (
        <div className="mt-4">
          <Button
            color="primary"
            radius="full"
            className="font-medium"
            onPress={() => void evm.connect()}
          >
            Connect wallet
          </Button>
        </div>
      )}
      {evm.account && (
        <div className="mt-4 space-y-6">
          <p className="text-sm text-muted">
            Bidding as{' '}
            <ChainLink href={hashscan.sepoliaAddress(evm.account)}>
              {evm.account}
            </ChainLink>{' '}
            on Sepolia. The bid owner is this address; the auction hook requires
            a plain wallet.
          </p>
          {wrongChain && (
            <Button
              variant="bordered"
              radius="full"
              className="border-control text-fg"
              onPress={() => void evm.switchToSepolia()}
            >
              Switch to Sepolia
            </Button>
          )}
          {c && !wrongChain && (
            <>
              <div className="grid gap-8 sm:grid-cols-2">
                <Input
                  label={`Amount in ${c.currency.symbol}`}
                  labelPlacement="outside"
                  placeholder="5.00"
                  inputMode="decimal"
                  value={amount}
                  onValueChange={(v) => {
                    setAmount(v)
                    reset()
                  }}
                  description={`Minimum ${fromAtomic(c.minBid, c.currency.decimals)} ${c.currency.symbol}`}
                  variant="bordered"
                  radius="lg"
                  autoComplete="off"
                  classNames={inputClass}
                />
                <Input
                  label={`Maximum price per share in ${c.currency.symbol}`}
                  labelPlacement="outside"
                  placeholder="0.50"
                  inputMode="decimal"
                  value={maxPrice}
                  onValueChange={(v) => {
                    setMaxPrice(v)
                    reset()
                  }}
                  description={
                    snapped
                      ? `Snaps to ${snapped} on the tick grid`
                      : `Must exceed the clearing price`
                  }
                  variant="bordered"
                  radius="lg"
                  autoComplete="off"
                  classNames={inputClass}
                />
              </div>
              <Button
                color="primary"
                radius="full"
                className="font-medium"
                isLoading={busy && !plan}
                isDisabled={busy}
                onPress={() => void prepare()}
              >
                Check bid
              </Button>
            </>
          )}
          {problems.length > 0 && (
            <ul role="alert" className="space-y-1 text-sm text-fg">
              {problems.map((p) => (
                <li key={p}>{p}</li>
              ))}
            </ul>
          )}
          {plan && (
            <ol className="space-y-4">
              {plan.map((t, i) => (
                <li key={t.step} className="rounded-2xl border border-line p-4">
                  <p className="text-sm text-fg">
                    {i + 1}. {t.title}
                    {i < index && ' (done)'}
                  </p>
                  <dl className="fig mt-3 space-y-1 text-xs text-muted">
                    {t.lines.map(([k, v]) => (
                      <div key={k} className="break-all">
                        <dt className="inline">{k}: </dt>
                        <dd className="inline text-fg/90">{v}</dd>
                      </div>
                    ))}
                  </dl>
                  {i === index && (
                    <Button
                      className="mt-4 font-medium"
                      color="primary"
                      radius="full"
                      size="sm"
                      isLoading={busy}
                      onPress={() => void sendStep()}
                    >
                      Sign in wallet
                    </Button>
                  )}
                  {hashes[i] && (
                    <p className="mt-3 text-xs">
                      <ChainLink href={hashscan.sepoliaTx(hashes[i])}>
                        {hashes[i].slice(0, 18)}
                      </ChainLink>
                    </p>
                  )}
                </li>
              ))}
            </ol>
          )}
          {plan && index >= plan.length && (
            <p role="status" className="text-sm text-fg">
              Bid placed. The auction numbers above update on the next block.
            </p>
          )}
          {error && (
            <p role="alert" className="text-sm text-fg">
              {error}
            </p>
          )}
          {evm.error && (
            <p role="alert" className="text-sm text-fg">
              {evm.error}
            </p>
          )}
        </div>
      )}
    </Frame>
  )
}
