import { Link, createFileRoute } from '@tanstack/react-router'
import { useQuery } from '@tanstack/react-query'
import {
  ErrorState,
  Loading,
  errorMessage,
} from '@/components/elements/QueryState'
import StatusPill from '@/components/elements/StatusPill'
import { useReveal } from '@/hooks/useReveal'
import Reveal from '@/components/elements/Reveal'
import ChainLink from '@/components/elements/ChainLink'
import { casesQuery } from '@/lib/api/queries'
import { formatDateTime, humanize } from '@/utils/format'
import { hashscan } from '@/utils/hashscan'
import { pageMeta } from '@/lib/seo'

export const Route = createFileRoute('/cases/')({
  loader: ({ context }) =>
    context.queryClient.ensureQueryData(casesQuery).catch(() => null),
  head: ({ loaderData }) => ({
    meta: pageMeta(
      'Docket | Fiduciary',
      loaderData
        ? `${loaderData.cases.length} agent wind-down cases on the public docket.`
        : 'The public docket of agent wind-down cases.',
    ),
  }),
  component: CasesPage,
})

function CasesPage() {
  const q = useQuery(casesQuery)
  const rows = useReveal<HTMLTableSectionElement>(0.03, q.data?.cases.length)
  return (
    <div className="px-5 py-12 sm:px-8 lg:px-12 lg:py-16">
      <Reveal>
        <p className="label">Chapter</p>
        <h1 className="display mt-3 text-5xl sm:text-6xl">The docket</h1>
        <p className="mt-5 max-w-xl text-muted">
          Every wind-down is a public case. Events are posted to a Hedera topic
          as they happen, so the record cannot be edited after the fact.
        </p>
      </Reveal>

      <div className="mt-10">
        {q.isPending && <Loading rows={4} label="Loading cases" />}
        {q.isError && (
          <ErrorState
            message={errorMessage(q.error)}
            onRetry={() => void q.refetch()}
          />
        )}
        {q.data && q.data.cases.length === 0 && (
          <p className="rounded-[32px] border border-dashed border-line-strong p-6 text-sm text-muted">
            No cases have been opened yet. That is the good outcome.
          </p>
        )}
        {q.data && q.data.cases.length > 0 && (
          <div className="overflow-x-auto rounded-[20px] border border-line">
            <table className="hairline-table w-full min-w-[40rem] border-collapse text-sm">
              <caption className="sr-only">Chapter cases</caption>
              <thead>
                <tr className="border-b border-line bg-raised/60">
                  {[
                    'Case',
                    'Agent account',
                    'Trigger',
                    'Status',
                    'Opened',
                    'Estate',
                  ].map((h) => (
                    <th key={h} scope="col" className="label px-4 py-3">
                      {h}
                    </th>
                  ))}
                </tr>
              </thead>
              <tbody ref={rows} className="divide-y divide-line">
                {q.data.cases.map((c) => (
                  <tr
                    key={c.id}
                    className="transition-colors hover:bg-fg/[0.03]"
                  >
                    <td className="px-4 py-3">
                      <Link
                        to="/cases/$id"
                        params={{ id: c.id }}
                        className="fig text-fg underline decoration-control underline-offset-4 hover:decoration-fg hover:decoration-2"
                      >
                        {c.id.slice(0, 10)}
                      </Link>
                    </td>
                    <td className="px-4 py-3">
                      <ChainLink href={hashscan.account(c.account)}>
                        {c.account}
                      </ChainLink>
                    </td>
                    <td className="px-4 py-3 text-muted">
                      {humanize(c.trigger)}
                    </td>
                    <td className="px-4 py-3">
                      <StatusPill status={c.status} />
                    </td>
                    <td className="fig px-4 py-3 text-muted">
                      {formatDateTime(c.createdAt)}
                    </td>
                    <td className="px-4 py-3">
                      {c.estateAccount ? (
                        <ChainLink href={hashscan.account(c.estateAccount)}>
                          {c.estateAccount}
                        </ChainLink>
                      ) : (
                        <span className="text-muted">none yet</span>
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>
    </div>
  )
}
