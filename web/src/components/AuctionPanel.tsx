import { Link } from '@tanstack/react-router'
import { useQuery } from '@tanstack/react-query'
import { useMemo } from 'react'
import ChainLink from '@/components/elements/ChainLink'
import {
  ErrorState,
  Loading,
  errorMessage,
} from '@/components/elements/QueryState'
import { Stat } from '@/components/OpinionView'
import { ApiError } from '@/lib/api/client'
import { auctionQuery } from '@/lib/api/queries'
import { priceSeries } from '@/lib/api/series'
import { humanize } from '@/utils/format'
import { hashscan } from '@/utils/hashscan'

type Point = { block: string; price: number }

const dollars = (v: string | null | undefined) => {
  const n = Number(v)
  return v && Number.isFinite(n)
    ? `$${n.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 4 })}`
    : 'n/a'
}

/** Price per share by block: the API's snapshot history plus the latest point, refreshed by each poll. */
function PriceChart({
  points,
  floor,
}: {
  points: Array<Point>
  floor: number | null
}) {
  const W = 640
  const H = 180
  const pad = { l: 8, r: 8, t: 12, b: 20 }
  const values = [
    ...points.map((p) => p.price),
    ...(floor === null ? [] : [floor]),
  ]
  const max = Math.max(...values, 0.0001)
  const min = Math.min(...values, 0)
  const span = max - min || 1
  const x = (i: number) =>
    pad.l +
    (points.length < 2
      ? (W - pad.l - pad.r) / 2
      : (i / (points.length - 1)) * (W - pad.l - pad.r))
  const y = (v: number) => pad.t + (1 - (v - min) / span) * (H - pad.t - pad.b)
  return (
    <svg
      viewBox={`0 0 ${W} ${H}`}
      className="h-auto w-full border border-line bg-ink"
      role="img"
      aria-label="Clearing price per share by block"
    >
      {floor !== null && (
        <>
          <line
            x1={pad.l}
            x2={W - pad.r}
            y1={y(floor)}
            y2={y(floor)}
            stroke="#afaaa1"
            strokeDasharray="4 4"
          />
          <text
            x={pad.l + 4}
            y={y(floor) - 5}
            fill="#afaaa1"
            fontSize="10"
            fontFamily="var(--font-mono)"
          >
            floor
          </text>
        </>
      )}
      {points.length > 1 && (
        <polyline
          fill="none"
          stroke="#f3eee3"
          strokeWidth="1.5"
          points={points.map((p, i) => `${x(i)},${y(p.price)}`).join(' ')}
        />
      )}
      {points.map((p, i) => (
        <circle
          key={p.block}
          cx={x(i)}
          cy={y(p.price)}
          r={i === points.length - 1 ? 4 : 2.5}
          fill={i === points.length - 1 ? '#e35236' : '#f3eee3'}
        />
      ))}
      <text
        x={pad.l}
        y={H - 5}
        fill="#afaaa1"
        fontSize="10"
        fontFamily="var(--font-mono)"
      >
        {points.length ? `block ${points[0].block}` : ''}
      </text>
    </svg>
  )
}

export default function AuctionPanel({ caseId }: { caseId: string }) {
  const q = useQuery(auctionQuery(caseId))
  const points = useMemo(() => (q.data ? priceSeries(q.data) : []), [q.data])
  const latest = q.data?.latest

  if (q.isPending) return <Loading rows={2} label="Loading auction" />
  if (q.error instanceof ApiError && q.error.code === 'NO_AUCTION') {
    return (
      <p className="text-sm text-muted">No auction was run for this case.</p>
    )
  }
  if (q.isError)
    return (
      <ErrorState
        message={errorMessage(q.error)}
        onRetry={() => void q.refetch()}
      />
    )

  const a = q.data
  const floor = Number(a.floorUsdcPerShare)
  const r = a.result
  return (
    <div className="space-y-5">
      <dl className="grid grid-cols-2 gap-px overflow-hidden rounded-[20px] border border-line bg-line sm:grid-cols-4">
        <Stat
          label="Phase"
          value={<span className="text-base">{humanize(a.phase)}</span>}
        />
        <Stat label="Floor per share" value={dollars(a.floorUsdcPerShare)} />
        <Stat
          label="Latest price"
          value={dollars(latest?.priceUsdcPerShare)}
          hint={latest ? `block ${latest.block}` : undefined}
        />
        <Stat
          label="Bids"
          value={a.bids ?? 'n/a'}
          hint={latest ? `raised ${dollars(latest.raisedUsdc)}` : undefined}
        />
      </dl>
      <PriceChart
        points={points}
        floor={a.floorUsdcPerShare && Number.isFinite(floor) ? floor : null}
      />
      {r && (
        <p className="text-sm text-muted">
          {r.graduated === false
            ? `No sale. ${r.noWinnerReason ? humanize(r.noWinnerReason) : ''}`
            : `Sold for ${dollars(r.proceedsUsdc)} at ${dollars(r.finalPriceUsdcPerShare)} per share.`}
        </p>
      )}
      <ul className="flex flex-wrap gap-x-6 gap-y-2 text-xs">
        {a.txs?.create && hashscan.sepoliaTx(a.txs.create) && (
          <li>
            <ChainLink href={hashscan.sepoliaTx(a.txs.create)}>
              auction created
            </ChainLink>
          </li>
        )}
        {a.txs?.fund && hashscan.sepoliaTx(a.txs.fund) && (
          <li>
            <ChainLink href={hashscan.sepoliaTx(a.txs.fund)}>
              auction funded
            </ChainLink>
          </li>
        )}
        {r?.winner && hashscan.sepoliaAddress(r.winner) && (
          <li>
            <ChainLink href={hashscan.sepoliaAddress(r.winner)}>
              winner
            </ChainLink>
          </li>
        )}
      </ul>
      <p className="text-sm">
        <Link to="/auction/$caseId" params={{ caseId }} className="step-link">
          Open the auction page
        </Link>
      </p>
    </div>
  )
}
