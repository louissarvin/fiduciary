import { Link, createFileRoute } from '@tanstack/react-router'
import { useQuery } from '@tanstack/react-query'
import { z } from 'zod'
import type { Opinion } from '@/lib/api/schemas'
import ChainLink from '@/components/elements/ChainLink'
import {
  ErrorState,
  Loading,
  errorMessage,
} from '@/components/elements/QueryState'
import {
  FigureGrid,
  Findings,
  HashList,
  OpinionHeader,
  PayerTable,
  ProofLinks,
  Stat,
} from '@/components/OpinionView'
import { ApiError } from '@/lib/api/client'
import { formatPct, humanize } from '@/utils/format'
import { hashscan, isHederaId } from '@/utils/hashscan'
import { pageMeta } from '@/lib/seo'
import { opinionQuery } from '@/lib/api/queries'

const AccountParam = z.string().regex(/^0\.0\.(?:0|[1-9]\d{0,18})$/)

export const Route = createFileRoute('/opinion/$account')({
  params: { parse: (p) => ({ account: AccountParam.parse(p.account) }) },
  loader: ({ context, params }) =>
    context.queryClient
      .ensureQueryData(opinionQuery(params.account))
      .catch(() => null),
  head: ({ loaderData, params }) => ({
    meta: pageMeta(
      `Opinion on ${params.account} | Fiduciary`,
      loaderData?.opinion
        ? `${loaderData.opinion.toLowerCase()} opinion on ${params.account}, ${loaderData.findings?.length ?? 0} findings. An opinion is a risk signal, not an accusation.`
        : `Fiduciary audit opinion on ${params.account}.`,
    ),
  }),
  component: OpinionPage,
})

function Section({
  title,
  children,
}: {
  title: string
  children: React.ReactNode
}) {
  return (
    <section className="mt-12">
      <h2 className="label mb-4">{title}</h2>
      {children}
    </section>
  )
}

function OpinionPage() {
  const { account } = Route.useParams()
  const valid = isHederaId(account)
  const q = useQuery({ ...opinionQuery(account), enabled: valid })

  return (
    <div className="px-5 py-12 sm:px-8 lg:px-12 lg:py-16">
      <p className="label">
        <Link to="/audit" className="transition-colors hover:text-fg">
          Audit
        </Link>{' '}
        / Opinion
      </p>
      <div className="mt-6">
        {!valid && (
          <ErrorState
            title="That is not an account id"
            message="Account ids look like 0.0.12345."
          />
        )}
        {valid && q.isPending && <Loading rows={5} label="Loading opinion" />}
        {q.error instanceof ApiError &&
          q.error.code === 'OPINION_NOT_FOUND' && (
            <ErrorState
              title="No opinion yet"
              message={`${account} has not been audited. You can order one for a small fee.`}
            />
          )}
        {q.isError &&
          !(
            q.error instanceof ApiError && q.error.code === 'OPINION_NOT_FOUND'
          ) && (
            <ErrorState
              message={errorMessage(q.error)}
              onRetry={() => void q.refetch()}
            />
          )}
        {q.data && <OpinionBody o={q.data} />}
      </div>
    </div>
  )
}

function OpinionBody({ o }: { o: Opinion }) {
  const rec = o.reconciliation
  const related = Object.entries(o.related ?? {})
  return (
    <>
      <OpinionHeader o={o} />

      {o.figures && (
        <Section title="Figures">
          <FigureGrid f={o.figures} />
        </Section>
      )}

      <Section title="Findings">
        <Findings items={o.findings ?? []} />
      </Section>

      <Section title="Who paid, and how close they are">
        <PayerTable payers={o.payers ?? []} />
        <p className="mt-3 max-w-2xl text-xs text-muted">
          Relatedness runs from 0 to 100. A high score means the payer shares a
          creator, funder or co-signer with the audited account. It is a signal
          to weigh, not proof of wrongdoing.
        </p>
      </Section>

      {related.length > 0 && (
        <Section title="Related accounts found">
          <ul className="grid gap-x-8 gap-y-3 sm:grid-cols-2">
            {related.map(([acct, why]) => (
              <li
                key={acct}
                className="flex items-baseline justify-between gap-4 border-b border-line pb-2"
              >
                <ChainLink href={hashscan.account(acct)}>{acct}</ChainLink>
                <span className="label">{humanize(why)}</span>
              </li>
            ))}
          </ul>
        </Section>
      )}

      {rec && (
        <Section title="Books against the ledger">
          <dl className="grid grid-cols-2 gap-px overflow-hidden rounded-[20px] border border-line bg-line sm:grid-cols-4">
            <Stat label="Ledger entries" value={rec.entries ?? 'n/a'} />
            <Stat
              label="Sales covered"
              value={formatPct(
                rec.salesCoverage === null || rec.salesCoverage === undefined
                  ? null
                  : rec.salesCoverage * 100,
              )}
            />
            <Stat label="Overstated" value={rec.overstatement ?? 'n/a'} />
            <Stat label="Unrecorded" value={rec.unrecordedCount ?? 'n/a'} />
          </dl>
        </Section>
      )}

      {o.testBuy && (
        <Section title="Test purchase">
          <p className="text-sm text-muted">
            <span className="fig text-fg">{o.testBuy.host}</span>:{' '}
            {o.testBuy.status ? humanize(o.testBuy.status) : 'no result'}
            {o.testBuy.delivered ? ', service delivered' : ''}
            {o.testBuy.latencyMs
              ? ` in ${(o.testBuy.latencyMs / 1000).toFixed(1)} s`
              : ''}
            .{o.testBuy.reason ? ` ${o.testBuy.reason}` : ''}
          </p>
        </Section>
      )}

      <Section title="Proof">
        <ProofLinks o={o} />
        {o.hashes && (
          <div className="mt-8">
            <HashList hashes={o.hashes} />
          </div>
        )}
      </Section>
    </>
  )
}
