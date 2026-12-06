import { Link, createFileRoute } from '@tanstack/react-router'
import { useQuery } from '@tanstack/react-query'
import { useEffect, useState } from 'react'
import { z } from 'zod'
import type { CaseDetail, Claim, DocketEvent } from '@/lib/api/schemas'
import ChainLink from '@/components/elements/ChainLink'
import Frame from '@/components/elements/Frame'
import {
  ErrorState,
  Loading,
  errorMessage,
} from '@/components/elements/QueryState'
import StatusPill from '@/components/elements/StatusPill'
import AuctionPanel from '@/components/AuctionPanel'
import { Stat } from '@/components/OpinionView'
import { useStagger } from '@/hooks/useStagger'
import { caseQuery } from '@/lib/api/queries'
import {
  formatDateTime,
  formatHbar,
  formatUsdMicro,
  formatUsdc,
  humanize,
} from '@/utils/format'
import { hashscan, normalizeTxId } from '@/utils/hashscan'
import { transactionResult } from '@/lib/mirror/client'
import { cnm } from '@/utils/style'
import { pageMeta } from '@/lib/seo'

const CaseIdParam = z.string().regex(/^[A-Za-z0-9_-]{1,64}$/)

export const Route = createFileRoute('/cases/$id')({
  params: { parse: (p) => ({ id: CaseIdParam.parse(p.id) }) },
  loader: ({ context, params }) =>
    context.queryClient
      .ensureQueryData(caseQuery(params.id))
      .then((c) => ({
        account: c.account,
        status: c.status,
        claims: c.claims.length,
        events: c.events.length,
      }))
      .catch(() => null),
  head: ({ loaderData, params }) => ({
    meta: pageMeta(
      `Case ${params.id.slice(0, 10)} | Fiduciary`,
      loaderData
        ? `Case on ${loaderData.account}: ${loaderData.status.toLowerCase().replace(/_/g, ' ')}, ${loaderData.claims} claims, ${loaderData.events} docket events.`
        : 'A Fiduciary wind-down case.',
    ),
  }),
  component: CasePage,
})

const CASE_ID = /^[A-Za-z0-9_-]{1,64}$/

const amountIn = (
  asset: string | null | undefined,
  atomic: string | null | undefined,
) =>
  asset === 'HBAR'
    ? formatHbar(atomic)
    : asset === 'USDC'
      ? formatUsdc(atomic)
      : (atomic ?? 'n/a')

const text = (p: Record<string, unknown>, k: string) => {
  const v = p[k]
  return typeof v === 'string' || typeof v === 'number' ? String(v) : undefined
}

function describe(e: DocketEvent): string {
  const p = e.payload
  switch (e.type) {
    case 'OPEN':
      return `Case opened on ${text(p, 'account') ?? 'the agent'}. ${text(p, 'reason') ?? ''}`.trim()
    case 'TURNOVER':
      return `Funds turned over to the estate: ${p.usdcAtomic && p.usdcAtomic !== '0' ? formatUsdc(text(p, 'usdcAtomic')) : formatHbar(text(p, 'tinybar'))}.`
    case 'CLAIM':
      return `Claim filed by ${text(p, 'claimant') ?? 'a creditor'} for ${amountIn(text(p, 'asset'), text(p, 'amountAtomic'))}.`
    case 'RULING':
      return text(p, 'reason') ?? 'Claim ruled on.'
    case 'DECISION':
      return (
        text(p, 'rationale') ??
        `Decision recorded: chapter ${text(p, 'chapter') ?? ''}.`
      )
    case 'CLOSE':
      return 'Estate paid out in a single batch. Case closed.'
    case 'NOTE':
      return [
        text(p, 'note') && humanize(text(p, 'note') ?? ''),
        text(p, 'reason'),
      ]
        .filter(Boolean)
        .join('. ')
    default:
      return 'Event recorded on the docket.'
  }
}

function CasePage() {
  const { id } = Route.useParams()
  const valid = CASE_ID.test(id)
  const q = useQuery({ ...caseQuery(id), enabled: valid })

  return (
    <div className="px-5 py-12 sm:px-8 lg:px-12 lg:py-16">
      <p className="label">
        <Link to="/cases" className="transition-colors hover:text-fg">
          Docket
        </Link>{' '}
        / Case
      </p>
      <div className="mt-6">
        {!valid && (
          <ErrorState
            title="That is not a case id"
            message="Open a case from the docket."
          />
        )}
        {valid && q.isPending && <Loading rows={6} label="Loading case" />}
        {q.isError && (
          <ErrorState
            message={errorMessage(q.error)}
            onRetry={() => void q.refetch()}
          />
        )}
        {q.data && <CaseBody c={q.data} />}
      </div>
    </div>
  )
}

function Section({
  title,
  children,
  id,
}: {
  title: string
  children: React.ReactNode
  id?: string
}) {
  return (
    <section className="mt-14" aria-labelledby={id}>
      <h2 id={id} className="label mb-4">
        {title}
      </h2>
      {children}
    </section>
  )
}

function ClaimsClock({ closesAt }: { closesAt: string | null | undefined }) {
  const target = closesAt ? new Date(closesAt).getTime() : NaN
  const [now, setNow] = useState<number | null>(null)
  useEffect(() => {
    setNow(Date.now())
    const t = window.setInterval(() => setNow(Date.now()), 1000)
    return () => window.clearInterval(t)
  }, [])
  if (!Number.isFinite(target)) return <>n/a</>
  if (now === null) return <>{formatDateTime(closesAt)}</>
  const left = Math.max(0, Math.floor((target - now) / 1000))
  if (left === 0) return <>Closed {formatDateTime(closesAt)}</>
  const m = Math.floor(left / 60)
  const s = String(left % 60).padStart(2, '0')
  return (
    <>
      {m}:{s} left
    </>
  )
}

function CaseBody({ c }: { c: CaseDetail }) {
  const docket = c.docketTopicId
  const events = [...c.events].sort((a, b) => (a.hcsSeq ?? 0) - (b.hcsSeq ?? 0))
  const timeline = useStagger<HTMLOListElement>(events.length)
  const reasons = c.triggerDetail?.reasons ?? []
  const wf = c.closeResult?.waterfall
  const closeId = c.closeTxId ? normalizeTxId(c.closeTxId) : null
  // The first mirror row for a batch id is the outer ATOMICBATCH; HashScan only opens it by its timestamp.
  const batch = useQuery({
    queryKey: ['tx', closeId],
    queryFn: ({ signal }) => transactionResult(closeId!, signal),
    enabled: !!closeId,
    staleTime: Infinity,
  })

  return (
    <>
      <Frame className="p-6 sm:p-10">
        <div className="flex flex-wrap items-start justify-between gap-4">
          <div>
            <p className="label">Case {c.id.slice(0, 10)}</p>
            <h1 className="display mt-2 text-4xl first-letter:uppercase sm:text-5xl">
              {humanize(c.trigger)}
            </h1>
            <p className="fig mt-3 break-all text-sm text-muted">
              Agent{' '}
              <ChainLink href={hashscan.account(c.account)}>
                {c.account}
              </ChainLink>
            </p>
            {c.agentId && (
              <p className="mt-2 text-sm">
                <Link
                  to="/agent/$agentId"
                  params={{ agentId: c.agentId }}
                  className="step-link"
                >
                  See this agent&apos;s registered identity
                </Link>
              </p>
            )}
          </div>
          <StatusPill status={c.status} />
        </div>
        {reasons.length > 0 && (
          <ul className="mt-5 list-inside list-disc text-sm text-muted">
            {reasons.map((r) => (
              <li key={r}>{r}</li>
            ))}
          </ul>
        )}
        {c.status === 'CLAIMS' && (
          <p className="mt-5 text-sm">
            <Link
              to="/claim/$caseId"
              params={{ caseId: c.id }}
              className="step-link"
            >
              File a claim on this case
            </Link>
          </p>
        )}
        <dl className="mt-8 grid grid-cols-2 gap-px overflow-hidden rounded-[20px] border border-line bg-line sm:grid-cols-4">
          <Stat label="Chapter" value={c.chapter ?? 'n/a'} />
          <Stat
            label="Opened"
            value={
              <span className="text-base">{formatDateTime(c.createdAt)}</span>
            }
          />
          <Stat
            label="Claims window"
            value={
              <span className="text-base">
                <ClaimsClock closesAt={c.claimsCloseAt} />
              </span>
            }
          />
          <Stat
            label="Estate"
            value={
              c.estateAccount ? (
                <ChainLink
                  href={hashscan.account(c.estateAccount)}
                  className="text-sm"
                >
                  {c.estateAccount}
                </ChainLink>
              ) : (
                'none'
              )
            }
          />
        </dl>
      </Frame>

      <Section title="Docket" id="docket">
        {events.length === 0 ? (
          <p className="text-sm text-muted">Nothing has been posted yet.</p>
        ) : (
          <ol
            ref={timeline}
            className="relative ml-2 border-l border-line-strong"
          >
            {events.map((e) => {
              const msg =
                docket && e.hcsSeq ? hashscan.message(docket, e.txId) : null
              return (
                <li key={e.id} className="relative pb-7 pl-6 last:pb-0">
                  <span
                    aria-hidden
                    className="absolute -left-[4.5px] top-1.5 size-2 rounded-full border border-fg bg-ink"
                  />
                  <div className="flex flex-wrap items-baseline gap-x-4 gap-y-1">
                    <span className="label text-fg">{e.type}</span>
                    <time
                      className="fig text-xs text-muted"
                      dateTime={e.createdAt}
                    >
                      {formatDateTime(e.createdAt)}
                    </time>
                    {msg && (
                      <ChainLink href={msg} className="text-xs">
                        message {e.hcsSeq}
                      </ChainLink>
                    )}
                    {e.txId && hashscan.tx(e.txId) && (
                      <ChainLink href={hashscan.tx(e.txId)} className="text-xs">
                        tx
                      </ChainLink>
                    )}
                  </div>
                  <p className="mt-1.5 max-w-2xl text-sm text-fg/90">
                    {describe(e)}
                  </p>
                </li>
              )
            })}
          </ol>
        )}
        {c.truncated?.events && (
          <p className="mt-3 text-xs text-muted">
            Older events are hidden. The full record is on the DOCKETS topic.
          </p>
        )}
      </Section>

      <Section title="Claims and rulings" id="claims">
        {c.claims.length === 0 ? (
          <p className="text-sm text-muted">No claims were filed.</p>
        ) : (
          <Claims
            claims={c.claims}
            docket={docket}
            asset={c.triggerDetail?.asset}
          />
        )}
      </Section>

      {c.decision && (
        <Section title="Decision" id="decision">
          <dl className="grid grid-cols-2 gap-px overflow-hidden rounded-[20px] border border-line bg-line sm:grid-cols-4">
            <Stat
              label="Liquidation value"
              value={formatUsd(c.decision.liquidationValueUsd)}
            />
            <Stat
              label="Going concern"
              value={formatUsd(c.decision.goingConcernValueUsd)}
            />
            <Stat
              label="Auction floor"
              value={formatUsd(c.decision.auctionFloorUsd)}
            />
            <Stat label="Shares" value={c.decision.supply ?? 'n/a'} />
          </dl>
          {c.decision.rationale && (
            <ul className="mt-4 max-w-2xl list-inside list-disc space-y-1 text-sm text-muted">
              {c.decision.rationale.map((r) => (
                <li key={r}>{r}</li>
              ))}
            </ul>
          )}
        </Section>
      )}

      {c.decision?.chapter === '11' && (
        <Section title="Auction" id="auction">
          <AuctionPanel caseId={c.id} />
        </Section>
      )}

      <Section title="Close" id="close">
        {!wf ? (
          <p className="text-sm text-muted">
            This case has not closed. The waterfall appears once the estate is
            paid out.
          </p>
        ) : (
          <>
            <div className="overflow-x-auto rounded-[20px] border border-line">
              <table className="hairline-table w-full min-w-[32rem] border-collapse text-sm">
                <caption className="sr-only">Payout waterfall</caption>
                <thead>
                  <tr className="border-b border-line bg-raised/60">
                    <th scope="col" className="label px-4 py-3">
                      Order
                    </th>
                    <th scope="col" className="label px-4 py-3">
                      Role
                    </th>
                    <th scope="col" className="label px-4 py-3">
                      Recipient
                    </th>
                    <th scope="col" className="label px-4 py-3 text-right">
                      Amount
                    </th>
                    <th scope="col" className="label px-4 py-3 text-right">
                      USD value
                    </th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-line">
                  {wf.lines.map((l, i) => (
                    <tr key={`${l.role}-${l.account}-${i}`}>
                      <td className="fig px-4 py-3 text-muted">{i + 1}</td>
                      <td className="label px-4 py-3 text-muted">
                        {humanize(l.role)}
                      </td>
                      <td className="px-4 py-3">
                        <ChainLink href={hashscan.account(l.account)}>
                          {l.account}
                        </ChainLink>
                      </td>
                      <td className="fig px-4 py-3 text-right">
                        {l.usdcMicro && l.usdcMicro !== '0'
                          ? formatUsdc(l.usdcMicro)
                          : formatHbar(l.tinybar)}
                      </td>
                      <td className="fig px-4 py-3 text-right">
                        {formatUsdMicro(l.usdMicro, true)}
                      </td>
                    </tr>
                  ))}
                </tbody>
                <tfoot>
                  <tr className="border-t border-line-strong">
                    <th scope="row" colSpan={4} className="label px-4 py-3">
                      Estate value
                    </th>
                    <td className="fig px-4 py-3 text-right text-fg">
                      {formatUsdMicro(wf.estateMicro, true)}
                    </td>
                  </tr>
                </tfoot>
              </table>
            </div>
            <p className="mt-3 max-w-2xl text-xs text-muted">
              Claims are paid in a fixed order. When the estate runs out, the
              claims behind it receive nothing.
            </p>
            <ul className="mt-5 grid gap-x-8 gap-y-3 sm:grid-cols-2">
              <li className="flex items-baseline justify-between gap-4 border-b border-line pb-2">
                <span className="label">Batch transaction</span>
                {c.closeTxId && (
                  <ChainLink
                    href={
                      (batch.data &&
                        hashscan.consensus(batch.data.consensus_timestamp)) ??
                      hashscan.tx(c.closeTxId)
                    }
                    className="text-xs"
                  >
                    view on HashScan
                  </ChainLink>
                )}
              </li>
              <li className="flex items-baseline justify-between gap-4 border-b border-line pb-2">
                <span className="label">Waterfall hash</span>
                <span
                  className="fig truncate text-xs text-muted"
                  title={c.closeResult?.waterfallHash ?? ''}
                >
                  {c.closeResult?.waterfallHash?.slice(0, 18)}
                </span>
              </li>
              {c.closeResult?.microUsdPerHbar && (
                <li className="flex items-baseline justify-between gap-4 border-b border-line pb-2">
                  <span className="label">HBAR price</span>
                  <span className="fig text-xs text-muted">
                    {formatUsdMicro(c.closeResult.microUsdPerHbar, true)} via{' '}
                    {c.closeResult.priceSource ?? 'oracle'}
                  </span>
                </li>
              )}
            </ul>
          </>
        )}
      </Section>
    </>
  )
}

const formatUsd = (v: string | null | undefined) =>
  v === null || v === undefined || v === ''
    ? 'n/a'
    : `$${Number(v).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`

function Claims({
  claims,
  docket,
  asset,
}: {
  claims: Array<Claim>
  docket: string | null | undefined
  asset: string | null | undefined
}) {
  return (
    <ul className="divide-y divide-line border-y border-line">
      {claims.map((k) => {
        const ruled = !!k.ruling
        const msg =
          docket && k.docketSeq ? hashscan.message(docket) : null
        return (
          <li
            key={k.id}
            className="grid gap-3 py-5 lg:grid-cols-[16rem_1fr_14rem] lg:gap-8"
          >
            <div>
              <ChainLink href={hashscan.account(k.claimant)}>
                {k.claimant}
              </ChainLink>
              <p className="label mt-2">
                {k.cls ? humanize(k.cls) : 'unclassified'}
              </p>
              {k.relatedness !== null && k.relatedness !== undefined && (
                <p className="mt-1 text-xs text-muted">
                  Relatedness {k.relatedness}
                </p>
              )}
            </div>
            <div>
              <p className="text-sm text-muted">{k.note}</p>
              {k.reasons && k.reasons.length > 0 && (
                <ul className="mt-2 list-inside list-disc space-y-1 text-sm text-fg/90">
                  {k.reasons.map((r) => (
                    <li key={r}>{r}</li>
                  ))}
                </ul>
              )}
              {msg && (
                <p className="mt-2 text-xs">
                  <ChainLink href={msg}>ruling on HCS</ChainLink>
                </p>
              )}
            </div>
            <dl className="fig text-sm lg:text-right">
              <dt className="label">Claimed</dt>
              <dd>{amountIn(k.asset ?? asset, k.amountAtomic)}</dd>
              <dt className="label mt-2">Allowed</dt>
              <dd
                className={cnm(
                  ruled && k.ruling === 'REJECT' && 'line-through',
                )}
              >
                {ruled
                  ? amountIn(k.asset ?? asset, k.allowedAtomic)
                  : 'pending'}
              </dd>
              {ruled && (
                <dd className="label mt-1 text-muted">
                  {k.ruling ? humanize(k.ruling) : ''}
                </dd>
              )}
            </dl>
          </li>
        )
      })}
    </ul>
  )
}
