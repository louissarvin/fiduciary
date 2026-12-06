import { Link } from '@tanstack/react-router'
import type { Opinion } from '@/lib/api/schemas'
import ChainLink from '@/components/elements/ChainLink'
import { useReveal } from '@/hooks/useReveal'
import Frame from '@/components/elements/Frame'
import Verdict, { verdictMeaning } from '@/components/elements/Verdict'
import { findingSentence, hasSentence, payerClass } from '@/utils/findings'
import { hashscan, safeHashscanUrl } from '@/utils/hashscan'
import {
  codeLabel,
  formatDateTime,
  formatPct,
  formatUsdMicro,
  truncateMiddle,
} from '@/utils/format'

type Figures = NonNullable<Opinion['figures']>
type Finding = NonNullable<Opinion['findings']>[number]

/** Renders text with any Hedera account ids turned into HashScan links. */
export function LinkedText({ text }: { text: string }) {
  return text.split(/(0\.0\.\d{1,19})/).map((part, i) =>
    i % 2 === 1 ? (
      <ChainLink key={i} href={hashscan.account(part)}>
        {part}
      </ChainLink>
    ) : (
      part
    ),
  )
}

export function Stat({
  label,
  value,
  hint,
}: {
  label: string
  value: React.ReactNode
  hint?: string
}) {
  return (
    <div className="bg-ink p-4 sm:p-5">
      <dt className="label">{label}</dt>
      <dd className="fig mt-2 text-xl text-fg sm:text-2xl">{value}</dd>
      {hint && <p className="mt-1 text-xs text-muted">{hint}</p>}
    </div>
  )
}

export function FigureGrid({ f }: { f: Figures }) {
  return (
    <dl className="grid grid-cols-2 gap-px overflow-hidden rounded-[20px] border border-line bg-line sm:grid-cols-4">
      <Stat label="Revenue" value={formatUsdMicro(f.revenueUsdMicro)} />
      <Stat
        label="Related share"
        value={formatPct(f.relatedSharePct, 1)}
        hint="from linked accounts"
      />
      <Stat
        label="Independent payers"
        value={f.independentPayers ?? 'n/a'}
        hint={`of ${f.payers ?? 'n/a'} paying`}
      />
      <Stat
        label="Wash score"
        value={f.washScore ?? 'n/a'}
        hint="0 low, 100 high"
      />
      <Stat label="Margin" value={formatPct(f.marginPct, 1)} />
      <Stat
        label="Arms-length margin"
        value={formatPct(f.armsLengthMarginPct, 1)}
        hint="independent revenue only"
      />
      <Stat label="Sales" value={f.sales ?? 'n/a'} />
      <Stat label="Costs" value={formatUsdMicro(f.costsUsdMicro)} />
    </dl>
  )
}

export function Findings({ items }: { items: Array<Finding> }) {
  if (!items.length)
    return <p className="text-sm text-muted">No findings were raised.</p>
  return (
    <ul className="divide-y divide-line border-y border-line">
      {items.map((x) => (
        <li
          key={x.code}
          title={x.code}
          className="grid gap-1 py-3 sm:grid-cols-[1fr_3rem] sm:gap-4"
        >
          <div>
            <p className="text-sm text-fg">
              {findingSentence(x.code, x.detail)}
            </p>
            {x.detail &&
              hasSentence(x.code) &&
              /^(risk signal|endpoint)/.test(x.detail) && (
                <p className="mt-0.5 text-xs text-muted">
                  {x.detail.replace(/^risk signal: /, '')}
                </p>
              )}
          </div>
          <span
            className="fig text-sm text-muted sm:text-right"
            aria-label="Score"
          >
            {x.score ?? ''}
          </span>
        </li>
      ))}
    </ul>
  )
}

export function PayerTable({
  payers,
}: {
  payers: NonNullable<Opinion['payers']>
}) {
  const rows = useReveal<HTMLTableSectionElement>(0.03, payers.length)
  if (!payers.length)
    return (
      <p className="text-sm text-muted">
        No paying accounts were found in the audit window.
      </p>
    )
  return (
    <div className="overflow-x-auto rounded-[20px] border border-line">
      <table className="hairline-table w-full min-w-[44rem] border-collapse text-sm">
        <caption className="sr-only">
          Payers with relatedness score and evidence
        </caption>
        <thead>
          <tr className="border-b border-line bg-raised/60">
            {[
              'Payer',
              'Paid',
              'Payments',
              'Relatedness',
              'Class',
              'Evidence',
            ].map((h) => (
              <th key={h} scope="col" className="label px-4 py-3">
                {h}
              </th>
            ))}
          </tr>
        </thead>
        <tbody ref={rows} className="divide-y divide-line">
          {payers.map((p) => (
            <tr key={p.account} className="align-top">
              <td className="px-4 py-3">
                <ChainLink
                  href={safeHashscanUrl(p.link) ?? hashscan.account(p.account)}
                >
                  {p.account}
                </ChainLink>
              </td>
              <td className="fig px-4 py-3">{formatUsdMicro(p.usdMicro)}</td>
              <td className="fig px-4 py-3">{p.payments ?? 'n/a'}</td>
              <td className="px-4 py-3">
                <span className="fig">{p.relatedness ?? 'n/a'}</span>
                <span
                  aria-hidden
                  className="mt-1.5 block h-px w-16 bg-line-strong"
                >
                  <span
                    className="block h-px bg-fg"
                    style={{
                      width: `${Math.min(100, Math.max(0, p.relatedness ?? 0))}%`,
                    }}
                  />
                </span>
              </td>
              <td className="label px-4 py-3 text-muted">
                {p.class ? payerClass(p.class) : 'n/a'}
              </td>
              <td className="px-4 py-3">
                {p.evidence?.length ? (
                  <ul className="space-y-1">
                    {p.evidence.map((e, i) => (
                      <li key={`${e.kind}-${i}`} className="text-muted">
                        <span className="label mr-2">{codeLabel(e.kind)}</span>
                        {e.detail ? <LinkedText text={e.detail} /> : null}
                      </li>
                    ))}
                  </ul>
                ) : (
                  <span className="text-muted">No links found</span>
                )}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  )
}

export function ProofLinks({ o }: { o: Opinion }) {
  const l = o.links
  const rows: Array<[string, string | null]> = [
    ['Audited account', hashscan.account(o.account)],
    ['Fee payment', safeHashscanUrl(l?.feeTx)],
    ['Opinion on HCS', safeHashscanUrl(l?.opinionMessage)],
    ['Opinion transaction', safeHashscanUrl(l?.opinionTx)],
    ['ERC-8004 feedback', safeHashscanUrl(l?.feedbackTx)],
    ['Ledger topic', o.ledgerTopicId ? hashscan.topic(o.ledgerTopicId) : null],
  ]
  const shown = rows.filter(([, href]) => href)
  return (
    <ul className="grid gap-x-8 gap-y-3 sm:grid-cols-2">
      {shown.map(([label, href]) => (
        <li
          key={label}
          className="flex items-baseline justify-between gap-4 border-b border-line pb-2"
        >
          <span className="label">{label}</span>
          <ChainLink href={href}>
            {label === 'Audited account' ? o.account : 'HashScan'}
          </ChainLink>
        </li>
      ))}
    </ul>
  )
}

export function HashList({ hashes }: { hashes: Record<string, string> }) {
  return (
    <dl className="grid gap-2 sm:grid-cols-2">
      {Object.entries(hashes).map(([k, v]) => (
        <div
          key={k}
          className="flex items-baseline justify-between gap-3 border-b border-line pb-2"
        >
          <dt className="label">{k}</dt>
          <dd className="fig text-xs text-muted" title={v}>
            {truncateMiddle(v, 10, 8)}
          </dd>
        </div>
      ))}
    </dl>
  )
}

/** Opinion header: the verdict seal and what it means, in plain words. */
export function OpinionHeader({ o }: { o: Opinion }) {
  return (
    <Frame className="p-6 sm:p-10">
      <div className="flex flex-col gap-8 sm:flex-row sm:items-center sm:justify-between">
        <div>
          <p className="label">Opinion on</p>
          <p className="fig mt-2 break-all text-xl">{o.account}</p>
          <h1 className="display mt-6 max-w-xl text-[clamp(2.5rem,5.5vw,4.25rem)]">
            {o.opinion
              ? `${verdictMeaning(o.opinion)}.`
              : 'No opinion has been published yet.'}
          </h1>
          <p className="mt-5 max-w-md text-muted">
            An opinion is a risk signal for readers, not a finding about
            anyone&apos;s intent. Every figure below links to its proof.
          </p>
          <p className="label mt-5">Issued {formatDateTime(o.finishedAt)}</p>
          {o.agentId && (
            <p className="mt-4 text-sm">
              <Link
                to="/agent/$agentId"
                params={{ agentId: o.agentId }}
                className="step-link"
              >
                See this agent&apos;s registered identity
              </Link>
            </p>
          )}
        </div>
        {o.opinion && <Verdict verdict={o.opinion} size="lg" stamp />}
      </div>
    </Frame>
  )
}
