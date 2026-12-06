import { Link } from '@tanstack/react-router'
import { useQueries, useQuery } from '@tanstack/react-query'
import { useEffect, useRef } from 'react'
import ChainLink from '@/components/elements/ChainLink'
import DotStrip from '@/components/elements/DotStrip'
import { ErrorState } from '@/components/elements/QueryState'
import Verdict from '@/components/elements/Verdict'
import { useStagger } from '@/hooks/useStagger'
import {
  auditQuery,
  booksQuery,
  caseQuery,
  casesQuery,
} from '@/lib/api/queries'
import { gsap } from '@/lib/gsap'
import { whenIntroDone } from '@/lib/intro'
import { hashscan, safeHashscanUrl } from '@/utils/hashscan'
import { prefersReducedMotion } from '@/utils/motion'
import { cnm } from '@/utils/style'

const AUDIT_ROWS = 4
const EVENT_ROWS = 3

const stamp = (iso: string) => `${iso.slice(5, 10)} ${iso.slice(11, 16)}`

function Row({
  className,
  children,
}: {
  className?: string
  children: React.ReactNode
}) {
  return (
    <li
      className={cnm(
        'flex min-h-[4.25rem] flex-col justify-center gap-2 border-t border-line px-6 py-3',
        className,
      )}
    >
      {children}
    </li>
  )
}

function Skeleton({ rows }: { rows: number }) {
  return (
    <ul aria-hidden>
      {Array.from({ length: rows }, (_, i) => (
        <li
          key={i}
          className="flex min-h-[4.25rem] flex-col justify-center gap-2 border-t border-line px-6 py-3"
        >
          <span className="h-3 w-2/3 rounded-full bg-fg/5" />
          <span className="h-2 w-1/2 rounded-full bg-fg/5" />
        </li>
      ))}
    </ul>
  )
}

/** The product as the hero: the latest audits and docket events, polled live from the API. */
export default function LiveConsole() {
  const root = useRef<HTMLDivElement>(null)
  const books = useQuery(booksQuery)
  const cases = useQuery(casesQuery)

  const audits = books.data
    ? [...books.data.audits.external.items, ...books.data.audits.demo.items]
        .sort((a, b) => b.date.localeCompare(a.date))
        .slice(0, AUDIT_ROWS)
    : []
  const details = useQueries({
    queries: audits.map((a) => auditQuery(a.auditId)),
  })

  const latestCase = cases.data?.cases[0]
  const docket = useQuery({
    ...caseQuery(latestCase?.id ?? ''),
    enabled: !!latestCase,
  })
  const events = docket.data
    ? [...docket.data.events].sort((a, b) => (a.hcsSeq ?? 0) - (b.hcsSeq ?? 0))
    : []
  const lastEvents = [...events].reverse().slice(0, EVENT_ROWS)

  const auditList = useStagger<HTMLUListElement>(audits.length)
  const eventList = useStagger<HTMLUListElement>(lastEvents.length)

  const ready = !!books.data && !!docket.data
  useEffect(() => {
    const el = root.current
    if (!ready || !el || prefersReducedMotion()) return
    let tween: gsap.core.Tween | undefined
    let cancelled = false
    void whenIntroDone().then(() => {
      if (cancelled) return
      tween = gsap.from(el.querySelectorAll('[data-dot]'), {
        scale: 0,
        autoAlpha: 0,
        duration: 0.3,
        ease: 'power2.out',
        stagger: { each: 0.012, from: 'start' },
      })
    })
    return () => {
      cancelled = true
      tween?.kill()
    }
  }, [ready])

  return (
    <div
      ref={root}
      className="min-w-0 overflow-hidden rounded-[32px] border border-line bg-raised"
    >
      <div className="flex items-center justify-between gap-4 px-6 py-4">
        <p className="label flex items-center gap-2 text-fg">
          <span aria-hidden className="size-1.5 rounded-full bg-fg" />
          Fiduciary console
        </p>
        <p className="label">live</p>
      </div>

      <h2 className="label border-t border-line px-6 pb-2 pt-4">
        Latest audits
      </h2>
      {books.isError ? (
        <div className="p-6">
          <ErrorState
            message="The console could not reach the API."
            onRetry={() => void books.refetch()}
          />
        </div>
      ) : books.isPending ? (
        <Skeleton rows={AUDIT_ROWS} />
      ) : audits.length === 0 ? (
        <p className="border-t border-line px-6 py-5 text-sm text-muted">
          No audits have been published yet.
        </p>
      ) : (
        <ul ref={auditList}>
          {audits.map((a, i) => {
            const d = details[i]?.data
            const payers = d?.payers?.length
            return (
              <Row key={a.auditId}>
                <div className="flex items-center justify-between gap-3">
                  <div className="flex min-w-0 items-baseline gap-3">
                    <time
                      className="fig hidden shrink-0 text-xs text-muted sm:block"
                      dateTime={a.date}
                    >
                      {stamp(a.date)}
                    </time>
                    <Link
                      to="/opinion/$account"
                      params={{ account: a.account }}
                      className="fig text-sm text-fg underline decoration-control decoration-1 underline-offset-4 hover:decoration-fg hover:decoration-2"
                    >
                      {a.account}
                    </Link>
                  </div>
                  {a.opinion ? (
                    <Verdict verdict={a.opinion} />
                  ) : (
                    <span className="label">{a.status}</span>
                  )}
                </div>
                <div className="flex items-center justify-between gap-3">
                  <span className="flex min-h-2 items-center gap-3">
                    <time
                      className="fig shrink-0 text-xs text-muted sm:hidden"
                      dateTime={a.date}
                    >
                      {stamp(a.date)}
                    </time>
                    {payers !== undefined ? (
                      <DotStrip
                        count={payers}
                        unit="payer"
                        stampLast={i === 0}
                      />
                    ) : (
                      <span className="label">reading payers</span>
                    )}
                  </span>
                  <span className="flex shrink-0 gap-3 text-xs">
                    <ChainLink href={safeHashscanUrl(a.links.feeTx)}>
                      fee
                    </ChainLink>
                    {a.links.opinionMessage && (
                      <ChainLink href={safeHashscanUrl(a.links.opinionMessage)}>
                        opinion
                      </ChainLink>
                    )}
                  </span>
                </div>
              </Row>
            )
          })}
        </ul>
      )}

      <h2 className="label border-t border-line px-6 pb-2 pt-4">
        Docket{latestCase ? `, case ${latestCase.id.slice(0, 8)}` : ''}
      </h2>
      {docket.isPending || cases.isPending ? (
        <Skeleton rows={EVENT_ROWS} />
      ) : events.length === 0 ? (
        <p className="border-t border-line px-6 py-5 text-sm text-muted">
          No cases have been opened.
        </p>
      ) : (
        <>
          <div className="border-t border-line px-6 py-3">
            <DotStrip count={events.length} unit="docket event" stampLast />
          </div>
          <ul ref={eventList}>
            {lastEvents.map((e) => {
              const msg =
                docket.data?.docketTopicId && e.hcsSeq
                  ? hashscan.message(docket.data.docketTopicId, e.txId)
                  : null
              return (
                <Row
                  key={e.id}
                  className="min-h-12 flex-row items-center justify-between gap-4 py-2"
                >
                  <span className="flex items-baseline gap-3">
                    <span className="label text-fg">{e.type}</span>
                    <time
                      className="fig text-xs text-muted"
                      dateTime={e.createdAt}
                    >
                      {stamp(e.createdAt)}
                    </time>
                  </span>
                  {msg && (
                    <ChainLink href={msg} className="text-xs">
                      message {e.hcsSeq}
                    </ChainLink>
                  )}
                </Row>
              )
            })}
          </ul>
        </>
      )}
    </div>
  )
}
