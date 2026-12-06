import { ClientOnly, Link, createFileRoute } from '@tanstack/react-router'
import { useQuery } from '@tanstack/react-query'
import { useState } from 'react'
import { z } from 'zod'
import { Button } from '@heroui/button'
import Reveal from '@/components/elements/Reveal'
import ChainLink from '@/components/elements/ChainLink'
import CodeBlock from '@/components/elements/CodeBlock'
import Frame from '@/components/elements/Frame'
import { ErrorState, Loading } from '@/components/elements/QueryState'
import StatusPill from '@/components/elements/StatusPill'
import { booksQuery, caseQuery, casesQuery } from '@/lib/api/queries'
import { hcsTopic } from '@/lib/api/schemas'
import { useHederaWallet, walletError } from '@/hooks/useHederaWallet'
import WalletPanel from '@/components/wallet/WalletPanel'
import { formatDateTime, humanize } from '@/utils/format'
import { hashscan } from '@/utils/hashscan'
import { cnm } from '@/utils/style'

const CaseId = z.string().regex(/^[A-Za-z0-9_-]{1,64}$/)
const AccountId = z.string().regex(/^0\.0\.(0|[1-9]\d{0,18})$/)

export const Route = createFileRoute('/approvals')({
  head: () => ({ meta: [{ title: 'Approvals | Fiduciary' }] }),
  validateSearch: z.object({
    caseId: CaseId.optional().catch(undefined),
    agent: AccountId.optional().catch(undefined),
  }),
  component: ApprovalsPage,
})

function ApprovalsPage() {
  return (
    <div className="px-5 py-12 sm:px-8 lg:px-12 lg:py-16">
      <Reveal>
        <p className="label">Approvals</p>
        <h1 className="display mt-3 text-5xl sm:text-6xl">Owner consent</h1>
        <p className="mt-5 max-w-xl text-muted">
          The agent&apos;s owner agrees to a wind-down when the agent goes quiet
          or petitions, and confirms the close when a case is ready. Each is a
          short message on a public Hedera topic: connect HashPack, check it,
          and your wallet signs it. Fiduciary never sees your keys.
        </p>
      </Reveal>
      <div className="mt-10">
        <ClientOnly
          fallback={<Loading rows={3} label="Loading wallet tools" />}
        >
          <ApprovalsPanel />
        </ClientOnly>
      </div>
    </div>
  )
}

function ApprovalsPanel() {
  const w = useHederaWallet()
  const search = Route.useSearch()
  const books = useQuery(booksQuery)
  const cases = useQuery(casesQuery)
  const [kind, setKind] = useState<'CLOSE' | 'WIND_DOWN'>(
    search.agent && !search.caseId ? 'WIND_DOWN' : 'CLOSE',
  )
  const [caseId, setCaseId] = useState(search.caseId ?? '')
  const [agent, setAgent] = useState(search.agent ?? '')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [result, setResult] = useState<{ txId: string; status: string } | null>(
    null,
  )

  const topic = hcsTopic(books.data, 'CONSENT')
  const selected = cases.data?.cases.find((c) => c.id === caseId)
  const validCase = CaseId.safeParse(caseId).success
  const validAgent = AccountId.safeParse(agent).success
  const detail = useQuery({
    ...caseQuery(caseId),
    enabled: kind === 'CLOSE' && validCase,
  })
  // The trustee's latest request carries the exact message to sign, bound to one waterfall hash.
  const request = detail.data?.events
    .filter((e) => e.type === 'CONSENT_REQUEST')
    .at(-1)?.payload.message
  // Shapes the backend accepts: close consent per case, petition consent per agent (notice or petition).
  const message =
    kind === 'CLOSE'
      ? validCase && request && typeof request === 'object'
        ? JSON.stringify(request)
        : null
      : validAgent
        ? JSON.stringify({
            t: 'CONSENT',
            agent,
            decision: 'PETITION',
            approve: true,
          })
        : null
  const blocked = kind === 'CLOSE' && selected?.status === 'CLOSED'

  const sign = async () => {
    if (!w.projectId || !topic || !message) return
    setBusy(true)
    setError(null)
    try {
      const wc = await w.wallet()
      setResult(await wc.submitTopicMessage(w.projectId, topic, message))
    } catch (e) {
      setError(walletError(e))
    } finally {
      setBusy(false)
    }
  }

  if (!w.configured) {
    return (
      <ErrorState
        title="Wallet sign-in is unavailable"
        message="Signing from the browser is off on this site, so owner consent cannot be given here yet."
      />
    )
  }

  return (
    <div className="grid gap-8 lg:grid-cols-2">
      <WalletPanel title="1. Connect" />

      <Frame className="p-6 sm:p-8">
        <h2 className="label">2. Choose what you approve</h2>
        <div className="mt-4 flex flex-wrap gap-2" role="radiogroup">
          {(
            [
              ['CLOSE', 'Close a case'],
              ['WIND_DOWN', 'Agree to a wind-down'],
            ] as const
          ).map(([k, label]) => (
            <button
              key={k}
              type="button"
              role="radio"
              aria-checked={kind === k}
              onClick={() => {
                setKind(k)
                setResult(null)
              }}
              className={cnm(
                'rounded-full border px-4 py-2 text-sm transition-colors',
                kind === k
                  ? 'border-fg bg-fg text-ink'
                  : 'border-control text-fg/90 hover:border-fg',
              )}
            >
              {label}
            </button>
          ))}
        </div>
        {kind === 'WIND_DOWN' ? (
          <>
            <label htmlFor="agent" className="mt-5 block text-sm text-muted">
              Agent account
            </label>
            <input
              id="agent"
              value={agent}
              placeholder={w.account ?? '0.0.12345'}
              onChange={(e) => {
                setAgent(e.target.value.trim())
                setResult(null)
              }}
              className="mt-2 w-full rounded-[14px] border border-control bg-ink px-3 py-2.5 text-sm text-fg"
            />
            {agent && !validAgent && (
              <p className="mt-2 text-xs text-stamp">Use the form 0.0.12345</p>
            )}
            <p className="mt-3 text-sm text-muted">
              Use this when your enrolled agent went quiet and Fiduciary put it
              on notice, or when it filed a petition. A solvent agent is never
              wound down on silence alone: the case opens only with this
              consent.
            </p>
          </>
        ) : (
          <>
            {cases.isPending && (
              <div className="mt-4">
                <Loading rows={2} label="Loading cases" />
              </div>
            )}
            {cases.data && (
              <>
                <label htmlFor="case" className="mt-4 block text-sm text-muted">
                  Case to close
                </label>
                <select
                  id="case"
                  value={caseId}
                  onChange={(e) => {
                    setCaseId(e.target.value)
                    setResult(null)
                  }}
                  className="mt-2 w-full rounded-[14px] border border-control bg-ink px-3 py-2.5 text-sm text-fg"
                >
                  <option value="">Select a case</option>
                  {cases.data.cases.map((c) => (
                    <option key={c.id} value={c.id}>
                      {c.id.slice(0, 10)} on {c.account}, {humanize(c.status)}
                    </option>
                  ))}
                </select>
              </>
            )}
            {selected && (
              <p className="mt-3 flex items-center gap-3 text-sm text-muted">
                <StatusPill status={selected.status} /> opened{' '}
                {formatDateTime(selected.createdAt)}.{' '}
                <Link
                  to="/cases/$id"
                  params={{ id: selected.id }}
                  className="step-link"
                >
                  Open the case
                </Link>
              </p>
            )}
            {selected?.status === 'CLOSED' && (
              <p className="mt-3 border-l-2 border-fg pl-3 text-sm text-fg/90">
                This case is already closed, so a new consent would have no
                effect.
              </p>
            )}
          </>
        )}
      </Frame>

      <Frame className="p-6 sm:p-8 lg:col-span-2">
        <h2 className="label">3. Check and sign</h2>
        {message && topic ? (
          <div className="mt-4 space-y-5">
            <p className="text-sm text-muted">
              Your wallet will submit this message to the consent topic{' '}
              <ChainLink href={hashscan.topic(topic)}>{topic}</ChainLink>. Only
              a message paid for by the agent&apos;s owner counts.
            </p>
            <CodeBlock label="HCS message" code={message} />
            <Button
              color="primary"
              radius="full"
              className="font-medium"
              isDisabled={!w.account || blocked}
              isLoading={busy}
              onPress={() => void sign()}
            >
              Sign and post consent
            </Button>
            {!w.account && (
              <p className="text-xs text-muted">Connect a wallet first.</p>
            )}
          </div>
        ) : (
          <p className="mt-4 text-sm text-muted">
            {books.isPending
              ? 'Reading the consent topic.'
              : kind === 'CLOSE'
                ? validCase && detail.data
                  ? 'The trustee has not asked the owner to approve a close for this case yet. The request appears here once it does.'
                  : 'Choose a case to see the message you would sign.'
                : 'Enter the agent account to see the message you would sign.'}
          </p>
        )}
        {error && (
          <div className="mt-5">
            <ErrorState title="Not posted" message={error} />
          </div>
        )}
        {result && (
          <p className="mt-5 text-sm" role="status">
            Posted with status {result.status}.{' '}
            <ChainLink href={hashscan.tx(result.txId)}>
              View the transaction
            </ChainLink>
          </p>
        )}
      </Frame>
    </div>
  )
}
