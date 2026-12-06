import { Link, createFileRoute } from '@tanstack/react-router'
import { useQuery } from '@tanstack/react-query'
import type { Books } from '@/lib/api/schemas'
import { useReveal } from '@/hooks/useReveal'
import Reveal from '@/components/elements/Reveal'
import ChainLink from '@/components/elements/ChainLink'
import Frame from '@/components/elements/Frame'
import {
  ErrorState,
  Loading,
  errorMessage,
} from '@/components/elements/QueryState'
import Verdict from '@/components/elements/Verdict'
import { FigureGrid, Findings, HashList, Stat } from '@/components/OpinionView'
import { booksQuery } from '@/lib/api/queries'
import { pageMeta } from '@/lib/seo'
import {
  formatDateTime,
  formatPct,
  formatUsdMicro,
  humanize,
} from '@/utils/format'
import { hashscan, safeHashscanUrl } from '@/utils/hashscan'
import { cnm } from '@/utils/style'

export const Route = createFileRoute('/books')({
  loader: ({ context }) =>
    context.queryClient.ensureQueryData(booksQuery).catch(() => null),
  head: ({ loaderData }) => ({
    meta: pageMeta(
      'Our books | Fiduciary',
      loaderData
        ? `Fiduciary's own ledger: ${loaderData.pnl.entries} entries, ${loaderData.network.auditsPublished} audits published, ${loaderData.network.cases} cases.`
        : "Fiduciary's own ledger, audited by itself.",
    ),
  }),
  component: BooksPage,
})

function Section({
  title,
  id,
  children,
}: {
  title: string
  id?: string
  children: React.ReactNode
}) {
  return (
    <section
      id={id}
      className="mt-14 scroll-mt-8"
      aria-labelledby={id ? `${id}-h` : undefined}
    >
      <h2 id={id ? `${id}-h` : undefined} className="label mb-4">
        {title}
      </h2>
      {children}
    </section>
  )
}

function BooksPage() {
  const q = useQuery(booksQuery)
  return (
    <div className="px-5 py-12 sm:px-8 lg:px-12 lg:py-16">
      <Reveal>
        <p className="label">Books</p>
        <h1 className="display mt-3 text-5xl sm:text-6xl">
          What we earn, and who pays us
        </h1>
        <p className="mt-5 max-w-xl text-muted">
          Fiduciary publishes its own profit and loss, rebuilt from the same
          ledger it audits others with. We also audit ourselves, and we show the
          result as it is.
        </p>
      </Reveal>
      <div className="mt-10">
        {q.isPending && <Loading rows={6} label="Loading the books" />}
        {q.isError && (
          <ErrorState
            message={errorMessage(q.error)}
            onRetry={() => void q.refetch()}
          />
        )}
        {q.data && <BooksBody b={q.data} />}
      </div>
    </div>
  )
}

function BooksBody({ b }: { b: Books }) {
  const revenue = Number(b.pnl.revenueUsdMicro)
  const margin =
    revenue > 0 ? (Number(b.pnl.profitUsdMicro) / revenue) * 100 : null
  const lines = Object.entries(b.pnl.byCategory)
  const rev = lines.filter(([k]) => k.startsWith('REVENUE:'))
  const cost = lines.filter(([k]) => k.startsWith('COST:'))
  const equity = lines.filter(([k]) => k.startsWith('EQUITY_IN:'))
  const sa = b.selfAudit
  const { demo, external } = b.audits
  const audits = [...external.items, ...demo.items].sort((x, y) =>
    y.date.localeCompare(x.date),
  )
  const hcs = Object.entries(b.network.hcs ?? {})
  const rows = useReveal<HTMLTableSectionElement>(0.03, audits.length)

  return (
    <>
      <Frame className="overflow-hidden p-0">
        <dl className="grid grid-cols-2 gap-px bg-line sm:grid-cols-4">
          <Stat label="Revenue" value={formatUsdMicro(b.pnl.revenueUsdMicro)} />
          <Stat label="Costs" value={formatUsdMicro(b.pnl.costUsdMicro)} />
          <Stat label="Profit" value={formatUsdMicro(b.pnl.profitUsdMicro)} />
          <Stat
            label="Margin"
            value={margin === null ? 'n/a' : `${margin.toFixed(1)}%`}
          />
        </dl>
        <p className="label border-t border-line px-5 py-3">
          {b.pnl.entries} ledger entries, {b.pnl.payingCustomers} paying
          accounts. Owner funding of {formatUsdMicro(b.pnl.equityInUsdMicro)} is
          capital, not revenue.
        </p>
      </Frame>

      <Section title="Revenue by product">
        <Lines rows={rev} total={revenue} prefix="REVENUE:" />
        <h3 className="label mb-3 mt-8">Costs</h3>
        <Lines
          rows={cost}
          total={Number(b.pnl.costUsdMicro)}
          prefix="COST:"
          muted
        />
        <h3 className="label mb-3 mt-8">Capital in</h3>
        <Lines
          rows={equity}
          total={Number(b.pnl.equityInUsdMicro)}
          prefix="EQUITY_IN:"
          muted
        />
      </Section>

      <Section title="Revenue by counterparty">
        <Counterparties rows={b.pnl.byCounterparty ?? []} total={revenue} />
      </Section>

      <Section title="Audits we published">
        <p className="mb-4 max-w-2xl text-sm text-muted">
          {external.total === 0
            ? 'No outside team has bought an audit yet, so every paid audit below came from agents we run or created. We count those as related, and that is exactly why our self-audit reads the way it does.'
            : `${external.total} audit${external.total === 1 ? '' : 's'} came from outside teams. They are highlighted.`}
        </p>
        <div className="overflow-x-auto rounded-[20px] border border-line">
          <table className="hairline-table w-full min-w-[44rem] border-collapse text-sm">
            <caption className="sr-only">
              Audits by payer and relation to Fiduciary
            </caption>
            <thead>
              <tr className="border-b border-line bg-raised/60">
                {[
                  'Date',
                  'Audited',
                  'Paid by',
                  'Relation',
                  'Opinion',
                  'Proof',
                ].map((h) => (
                  <th key={h} scope="col" className="label px-4 py-3">
                    {h}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody ref={rows} className="divide-y divide-line">
              {audits.map((a) => (
                <tr
                  key={a.auditId}
                  className={cnm(a.relation === 'EXTERNAL' && 'bg-fg/[0.06]')}
                >
                  <td className="fig px-4 py-3 text-muted">
                    {formatDateTime(a.date)}
                  </td>
                  <td className="px-4 py-3">
                    <Link
                      to="/opinion/$account"
                      params={{ account: a.account }}
                      className="fig text-fg underline decoration-control underline-offset-4 hover:decoration-fg hover:decoration-2"
                    >
                      {a.account}
                    </Link>
                  </td>
                  <td className="px-4 py-3">
                    <ChainLink href={hashscan.account(a.payer)}>
                      {a.payer}
                    </ChainLink>
                  </td>
                  <td
                    className="label px-4 py-3"
                    title={a.relationReason ?? undefined}
                  >
                    <span
                      className={
                        a.relation === 'EXTERNAL' ? 'text-fg' : 'text-muted'
                      }
                    >
                      {a.relation === 'EXTERNAL' ? 'Outside team' : 'Ours'}
                    </span>
                  </td>
                  <td className="px-4 py-3">
                    {a.opinion ? (
                      <Verdict verdict={a.opinion} />
                    ) : (
                      <span className="label">{humanize(a.status)}</span>
                    )}
                  </td>
                  <td className="px-4 py-3 text-xs">
                    <ChainLink href={safeHashscanUrl(a.links.feeTx)}>
                      fee
                    </ChainLink>
                    {a.links.opinionMessage && (
                      <>
                        {' '}
                        <ChainLink
                          href={safeHashscanUrl(a.links.opinionMessage)}
                        >
                          opinion
                        </ChainLink>
                      </>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
        {demo.total > audits.length && (
          <p className="mt-2 text-xs text-muted">
            Showing the latest {audits.length} of {demo.total + external.total}.
          </p>
        )}
      </Section>

      <Section title="Network impact">
        <dl className="grid grid-cols-2 gap-px overflow-hidden rounded-[20px] border border-line bg-line sm:grid-cols-4">
          <Stat
            label="Accounts touched"
            value={b.network.accountsTouched ?? 'n/a'}
          />
          <Stat
            label="Transactions caused"
            value={b.network.transactionsCaused?.total ?? 'n/a'}
            hint={
              b.network.transactionsCaused
                ? `${b.network.transactionsCaused.auditor} auditor, ${b.network.transactionsCaused.trustee} trustee`
                : undefined
            }
          />
          <Stat label="Batch closes" value={b.network.batchCloses} />
          <Stat label="ERC-8004 feedback" value={b.network.erc8004Feedback} />
        </dl>
        {hcs.length > 0 && (
          <ul className="mt-5 grid gap-x-8 gap-y-3 sm:grid-cols-2">
            {hcs.map(([name, t]) => (
              <li
                key={name}
                className="flex items-baseline justify-between gap-4 border-b border-line pb-2"
              >
                <span className="label">{name} topic</span>
                <span className="flex items-baseline gap-3">
                  <span className="fig text-xs text-muted">
                    {t.messages} messages
                  </span>
                  <ChainLink href={hashscan.topic(t.topicId)}>
                    {t.topicId}
                  </ChainLink>
                </span>
              </li>
            ))}
          </ul>
        )}
        <ul className="mt-5 grid gap-x-8 gap-y-3 sm:grid-cols-2">
          <li className="flex items-baseline justify-between gap-4 border-b border-line pb-2">
            <span className="label">Auditor account</span>
            <ChainLink href={hashscan.account(b.accounts.auditor)}>
              {b.accounts.auditor}
            </ChainLink>
          </li>
          <li className="flex items-baseline justify-between gap-4 border-b border-line pb-2">
            <span className="label">Trustee account</span>
            <ChainLink href={hashscan.account(b.accounts.trustee)}>
              {b.accounts.trustee}
            </ChainLink>
          </li>
        </ul>
      </Section>

      {sa && (
        <Section title="Our own audit" id="self-audit">
          <Frame className="p-6 sm:p-10">
            <div className="flex flex-col gap-6 sm:flex-row sm:items-start sm:justify-between">
              <div className="max-w-xl">
                <h3 className="display text-3xl sm:text-4xl">
                  We audited ourselves.
                </h3>
                <p className="mt-3 text-muted">{sa.label}</p>
                <p className="label mt-4">
                  Issued {formatDateTime(sa.finishedAt)}
                </p>
              </div>
              {sa.opinion && <Verdict verdict={sa.opinion} size="lg" stamp />}
            </div>
            {sa.opinion === 'ADVERSE' && sa.figures && (
              <p className="mt-6 max-w-2xl border-l-2 border-fg pl-4 text-sm text-fg/90">
                {formatPct(sa.figures.relatedSharePct, 0)} of our revenue came
                from accounts linked to us, and{' '}
                {sa.figures.independentPayers ?? 0} of our{' '}
                {sa.figures.payers ?? 0} payers are independent. That is why the
                verdict is adverse. We would rather show it than hide it.
              </p>
            )}
            {sa.figures && (
              <div className="mt-8">
                <FigureGrid f={sa.figures} />
              </div>
            )}
            <div className="mt-8">
              <Findings items={sa.findings ?? []} />
            </div>
            <ul className="mt-8 flex flex-wrap gap-x-6 gap-y-2 text-xs">
              {sa.links?.opinionMessage && (
                <li>
                  <ChainLink href={safeHashscanUrl(sa.links.opinionMessage)}>
                    opinion on HCS
                  </ChainLink>
                </li>
              )}
              {sa.links?.opinionTx && (
                <li>
                  <ChainLink href={safeHashscanUrl(sa.links.opinionTx)}>
                    opinion transaction
                  </ChainLink>
                </li>
              )}
              {sa.members.map((m) => (
                <li key={m}>
                  <ChainLink href={hashscan.account(m)}>{m}</ChainLink>
                </li>
              ))}
            </ul>
            {sa.hashes && (
              <div className="mt-8">
                <HashList hashes={sa.hashes} />
              </div>
            )}
          </Frame>
        </Section>
      )}
    </>
  )
}

function Lines({
  rows,
  total,
  prefix,
  muted,
}: {
  rows: Array<[string, string]>
  total: number
  prefix: string
  muted?: boolean
}) {
  if (!rows.length) return <p className="text-sm text-muted">Nothing booked.</p>
  return (
    <ul className="border-t border-line">
      {rows.map(([k, v]) => {
        const pct = total > 0 ? Math.min(100, (Number(v) / total) * 100) : 0
        return (
          <li
            key={k}
            className="grid grid-cols-[1fr_auto] items-baseline gap-x-6 border-b border-line py-3 sm:grid-cols-[14rem_1fr_8rem]"
          >
            <span className="text-sm text-fg/90">
              {humanize(k.slice(prefix.length))}
            </span>
            <span
              aria-hidden
              className="order-3 col-span-2 mt-2 h-px bg-line sm:order-none sm:col-span-1 sm:mt-0"
            >
              <span
                className={cnm('block h-px', muted ? 'bg-muted' : 'bg-fg')}
                style={{ width: `${pct}%` }}
              />
            </span>
            <span className="fig text-right text-sm">
              {formatUsdMicro(v, true)}
            </span>
          </li>
        )
      })}
    </ul>
  )
}

const RELATION: Record<string, string> = {
  external: 'Outside team',
  demo: 'Our demo fleet',
  self: 'Ourselves',
}
const relationLabel = (r: string) => RELATION[r] ?? humanize(r)

function Counterparties({
  rows,
  total,
}: {
  rows: NonNullable<Books['pnl']['byCounterparty']>
  total: number
}) {
  if (!rows.length)
    return <p className="text-sm text-muted">No revenue has been booked yet.</p>
  const sums = new Map<string, number>()
  for (const r of rows)
    sums.set(
      r.relation,
      (sums.get(r.relation) ?? 0) + Number(r.revenueUsdMicro),
    )
  sums.set('external', sums.get('external') ?? 0)
  const groups = ['external', 'demo', 'self']
    .filter((k) => sums.has(k))
    .concat(
      [...sums.keys()].filter((k) => !['external', 'demo', 'self'].includes(k)),
    )
  const outside = sums.get('external') ?? 0
  return (
    <>
      <p className="mb-4 max-w-2xl text-sm text-muted">
        {outside === 0
          ? 'No outside customers yet. Every payment so far came from our own demo agents, or from their estates, and we count all of it as related.'
          : 'Who actually paid us, from the ledger. Outside teams are paying accounts with no link to us that the audit engine could find. Everything else came from agents we run or created, and we count it as related.'}
      </p>
      <dl
        style={{ '--n': groups.length } as React.CSSProperties}
        className="grid grid-cols-2 gap-px overflow-hidden rounded-[20px] border border-line bg-line sm:grid-cols-[repeat(var(--n),minmax(0,1fr))]"
      >
        {groups.map((g) => (
          <Stat
            key={g}
            label={relationLabel(g)}
            value={formatUsdMicro(String(sums.get(g)))}
            hint={
              total > 0
                ? `${(((sums.get(g) ?? 0) / total) * 100).toFixed(1)}% of revenue`
                : undefined
            }
          />
        ))}
      </dl>
      <div className="mt-5 overflow-x-auto rounded-[20px] border border-line">
        <table className="hairline-table w-full min-w-[32rem] border-collapse text-sm">
          <caption className="sr-only">Revenue by paying account</caption>
          <thead>
            <tr className="border-b border-line bg-raised/60">
              <th scope="col" className="label px-4 py-3">
                Account
              </th>
              <th scope="col" className="label px-4 py-3">
                Relation
              </th>
              <th scope="col" className="label px-4 py-3 text-right">
                Payments
              </th>
              <th scope="col" className="label px-4 py-3 text-right">
                Revenue
              </th>
            </tr>
          </thead>
          <tbody className="divide-y divide-line">
            {rows.map((r) => (
              <tr
                key={r.account}
                className={cnm(r.relation === 'external' && 'bg-fg/[0.06]')}
              >
                <td className="px-4 py-3">
                  {r.via === 'estate' && r.debtor ? (
                    <>
                      <span className="text-sm">
                        Trustee fee from{' '}
                        <Link
                          to="/opinion/$account"
                          params={{ account: r.debtor }}
                          className="fig text-fg underline decoration-control underline-offset-4 hover:decoration-fg hover:decoration-2"
                        >
                          {r.debtor}
                        </Link>
                        &apos;s estate
                      </span>
                      <span className="mt-1 block text-xs">
                        <ChainLink href={hashscan.account(r.account)}>
                          {r.account}
                        </ChainLink>
                      </span>
                    </>
                  ) : (
                    <ChainLink href={hashscan.account(r.account)}>
                      {r.account}
                    </ChainLink>
                  )}
                </td>
                <td className="label px-4 py-3 text-muted">
                  {relationLabel(r.relation)}
                </td>
                <td className="fig px-4 py-3 text-right">{r.entries}</td>
                <td className="fig px-4 py-3 text-right">
                  {formatUsdMicro(r.revenueUsdMicro, true)}
                </td>
              </tr>
            ))}
          </tbody>
          <tfoot>
            <tr className="border-t border-line-strong">
              <th scope="row" colSpan={3} className="label px-4 py-3 text-left">
                Total revenue
              </th>
              <td className="fig px-4 py-3 text-right text-fg">
                {formatUsdMicro(String(total), true)}
              </td>
            </tr>
          </tfoot>
        </table>
      </div>
    </>
  )
}
