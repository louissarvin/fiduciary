import { Link, createFileRoute } from '@tanstack/react-router'
import { useQuery } from '@tanstack/react-query'
import Reveal from '@/components/elements/Reveal'
import ChainLink from '@/components/elements/ChainLink'
import Frame from '@/components/elements/Frame'
import {
  ErrorState,
  Loading,
  errorMessage,
} from '@/components/elements/QueryState'
import HcsFeed from '@/components/HcsFeed'
import { Stat } from '@/components/OpinionView'
import { agentDescriptorQuery, agentQuery, booksQuery } from '@/lib/api/queries'
import { pageMeta } from '@/lib/seo'
import { ApiError } from '@/lib/api/client'
import { hcsTopic } from '@/lib/api/schemas'
import { FIDUCIARY_AGENT_ID, HEDERA } from '@/lib/chains'
import { AGENT_ID, agentChainQuery, safeHttpsUrl } from '@/lib/evm/erc8004'
import { hashscan } from '@/utils/hashscan'

export const Route = createFileRoute('/agent/$agentId')({
  loader: ({ context, params }) =>
    context.queryClient
      .ensureQueryData(agentQuery(params.agentId))
      .catch(() => null),
  head: ({ loaderData, params }) => ({
    meta: pageMeta(
      `Agent ${params.agentId} | Fiduciary`,
      loaderData?.registration?.description ??
        `ERC-8004 identity and reputation of agent ${params.agentId} on Hedera testnet.`,
    ),
  }),
  params: {
    parse: (p) => {
      if (!AGENT_ID.test(p.agentId)) throw new Error('Invalid agent id')
      return { agentId: p.agentId }
    },
  },
  component: AgentPage,
})

const score = (s: { count: number; value: number } | null) =>
  s && s.count > 0
    ? `${s.value.toLocaleString('en-US', { maximumFractionDigits: 2 })} from ${s.count}`
    : 'No feedback yet'

function AgentPage() {
  const { agentId } = Route.useParams()
  const api = useQuery(agentQuery(agentId))
  const d = api.data
  // Only the all-clients average needs a direct registry read; the API covers the rest.
  const chain = useQuery({
    ...agentChainQuery(agentId, null),
    enabled: !!d,
  })
  const descriptor = useQuery(agentDescriptorQuery)
  const books = useQuery(booksQuery)
  const uriLink = safeHttpsUrl(d?.agentUri ?? null)
  const notFound = api.error instanceof ApiError && api.error.status === 404
  const fid = d?.reputation
  const fiduciaryScore =
    fid && Number(fid.count) > 0
      ? `${Number(fid.average).toLocaleString('en-US', { maximumFractionDigits: 2 })} from ${fid.count}`
      : 'No feedback yet'

  return (
    <div className="px-5 py-12 sm:px-8 lg:px-12 lg:py-16">
      <Reveal>
        <p className="label">ERC-8004 identity</p>
        <h1 className="display mt-3 text-5xl sm:text-6xl">Agent {agentId}</h1>
        <p className="mt-5 max-w-xl text-muted">
          Read live from the Hedera testnet identity and reputation registries.
          {agentId === FIDUCIARY_AGENT_ID && ' This is Fiduciary itself.'}
        </p>
      </Reveal>

      <div className="mt-10 space-y-8">
        {api.isPending && <Loading rows={3} label="Reading the registries" />}
        {notFound && (
          <ErrorState
            title="No such agent"
            message={`Agent ${agentId} is not registered on the Hedera identity registry.`}
          />
        )}
        {api.isError && !notFound && (
          <ErrorState
            message={errorMessage(api.error)}
            onRetry={() => void api.refetch()}
          />
        )}
        {d && (
          <>
            <dl className="grid grid-cols-1 gap-px overflow-hidden rounded-2xl border border-line bg-line sm:grid-cols-2">
              <Stat
                label="Reputation, all clients"
                value={
                  <span className="text-base">
                    {chain.data ? score(chain.data.summary) : 'Reading'}
                  </span>
                }
              />
              <Stat
                label="Fiduciary audit feedback"
                value={<span className="text-base">{fiduciaryScore}</span>}
              />
            </dl>

            <Frame className="p-6 sm:p-8">
              <h2 className="label">Identity</h2>
              <dl className="mt-4 space-y-4 text-sm">
                <Row k="Owner">
                  <ChainLink href={hashscan.evm(d.owner.evm)}>
                    {d.owner.evm}
                  </ChainLink>
                  {d.owner.account && (
                    <>
                      {' '}
                      <ChainLink href={hashscan.account(d.owner.account)}>
                        {d.owner.account}
                      </ChainLink>
                    </>
                  )}
                </Row>
                <Row k="Agent wallet">
                  {d.agentWallet ? (
                    <ChainLink href={hashscan.evm(d.agentWallet.evm)}>
                      {d.agentWallet.evm}
                    </ChainLink>
                  ) : (
                    <span className="text-muted">Not set</span>
                  )}
                </Row>
                <Row k="Registry">
                  <ChainLink href={hashscan.evm(HEDERA.identityRegistry)}>
                    {HEDERA.identityRegistry}
                  </ChainLink>
                </Row>
                <Row k="Reputation registry">
                  <ChainLink href={hashscan.evm(HEDERA.reputationRegistry)}>
                    {HEDERA.reputationRegistry}
                  </ChainLink>
                </Row>
                <Row k="Agent URI">
                  {uriLink ? (
                    <ChainLink href={uriLink}>{uriLink}</ChainLink>
                  ) : d.registration ? (
                    <span className="text-muted">Inline JSON card</span>
                  ) : (
                    <span className="fig break-all text-muted">
                      {(d.agentUri ?? 'none').slice(0, 120)}
                    </span>
                  )}
                </Row>
              </dl>
              {d.registration && (
                <div className="mt-6 border-t border-line pt-5 text-sm">
                  <p className="text-fg">{d.registration.name}</p>
                  {d.registration.description && (
                    <p className="mt-1 max-w-2xl text-muted">
                      {d.registration.description}
                    </p>
                  )}
                  {d.registration.services.length > 0 && (
                    <ul className="fig mt-3 space-y-1 text-xs text-muted">
                      {d.registration.services.map((sv) => (
                        <li
                          key={`${sv.name}:${sv.endpoint}`}
                          className="break-all"
                        >
                          {sv.name}: {sv.endpoint}
                        </li>
                      ))}
                    </ul>
                  )}
                </div>
              )}
            </Frame>
          </>
        )}

        {agentId === FIDUCIARY_AGENT_ID && (
          <Frame className="p-6 sm:p-8">
            <h2 className="label">Live on Hedera Consensus Service</h2>
            <div className="mt-6 grid gap-8 lg:grid-cols-2">
              <HcsFeed
                feed="OPINIONS"
                label="Opinions"
                topicId={hcsTopic(books.data, 'OPINIONS')}
              />
              <HcsFeed
                feed="DOCKETS"
                label="Dockets"
                topicId={hcsTopic(books.data, 'DOCKETS')}
              />
              <HcsFeed
                feed="LEDGER"
                label="Ledger"
                topicId={hcsTopic(books.data, 'LEDGER')}
              />
              <HcsFeed
                feed="AUDIT_TRAIL"
                label="Audit trail"
                topicId={
                  descriptor.data?.profile?.properties?.topics?.auditTrail
                }
              />
            </div>
          </Frame>
        )}
        <p className="text-sm text-muted">
          <Link to="/audit" className="step-link">
            Order an audit
          </Link>
        </p>
      </div>
    </div>
  )
}

function Row({ k, children }: { k: string; children: React.ReactNode }) {
  return (
    <div className="grid gap-1 sm:grid-cols-[11rem_1fr]">
      <dt className="label">{k}</dt>
      <dd className="fig break-all text-fg">{children}</dd>
    </div>
  )
}
