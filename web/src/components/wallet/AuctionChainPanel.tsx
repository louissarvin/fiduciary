import { useQuery } from '@tanstack/react-query'
import ChainLink from '@/components/elements/ChainLink'
import {
  ErrorState,
  Loading,
  errorMessage,
} from '@/components/elements/QueryState'
import { Stat } from '@/components/OpinionView'
import { chainAuctionQuery } from '@/lib/evm/cca'
import { q96ToAtomic } from '@/lib/evm/ccaMath'
import { fromAtomic } from '@/lib/units'
import { hashscan } from '@/utils/hashscan'

const price = (q96: bigint, decimals: number, sym: string) =>
  `${Number(fromAtomic(q96ToAtomic(q96), decimals)).toLocaleString('en-US', { maximumFractionDigits: 6 })} ${sym}`

/** Direct on-chain reads (auction getters, CCALens), independent of the Fiduciary API. */
export default function AuctionChainPanel({
  chainId,
  auction,
}: {
  chainId: number
  auction: string
}) {
  const q = useQuery(chainAuctionQuery(chainId, auction))
  if (q.isPending)
    return <Loading rows={2} label="Reading the auction contract" />
  if (q.isError)
    return (
      <ErrorState
        title="Could not read the contract"
        message={errorMessage(q.error)}
        onRetry={() => void q.refetch()}
      />
    )
  const c = q.data
  const { symbol, decimals } = c.currency
  const phase = !c.started
    ? 'Not started'
    : c.head >= c.endBlock
      ? 'Ended'
      : 'Open for bids'
  return (
    <div className="space-y-4">
      <dl className="grid grid-cols-2 gap-px overflow-hidden rounded-2xl border border-line bg-line sm:grid-cols-4">
        <Stat
          label="On chain"
          value={<span className="text-base">{phase}</span>}
          hint={`block ${c.head} of ${c.endBlock}`}
        />
        <Stat
          label="Clearing price per share"
          value={price(c.clearingQ96, decimals, symbol)}
        />
        <Stat
          label="Bids"
          value={c.bids.toString()}
          hint={`raised ${fromAtomic(c.currencyRaised, decimals)} ${symbol}`}
        />
        <Stat
          label="Hook minimum bid"
          value={`${fromAtomic(c.minBid, decimals)} ${symbol}`}
          hint={c.hook ? 'enforced by the validation hook' : 'no hook'}
        />
      </dl>
      <p className="text-xs text-muted">
        Auction{' '}
        <ChainLink
          href={
            chainId === 296
              ? hashscan.evm(auction)
              : hashscan.sepoliaAddress(auction)
          }
        >
          {auction}
        </ChainLink>
        {c.hook && (
          <>
            {' '}
            hook{' '}
            <ChainLink
              href={
                chainId === 296
                  ? hashscan.evm(c.hook)
                  : hashscan.sepoliaAddress(c.hook)
              }
            >
              {c.hook}
            </ChainLink>
          </>
        )}
      </p>
    </div>
  )
}
