import { ClientOnly, Link, createFileRoute } from '@tanstack/react-router'
import { useQuery } from '@tanstack/react-query'
import { z } from 'zod'
import Reveal from '@/components/elements/Reveal'
import Frame from '@/components/elements/Frame'
import AuctionPanel from '@/components/AuctionPanel'
import HcsFeed from '@/components/HcsFeed'
import AuctionChainPanel from '@/components/wallet/AuctionChainPanel'
import BidPanel from '@/components/wallet/BidPanel'
import { auctionQuery, booksQuery } from '@/lib/api/queries'
import { pageMeta } from '@/lib/seo'
import { hcsTopic } from '@/lib/api/schemas'

const CaseId = z.string().regex(/^[A-Za-z0-9_-]{1,64}$/)

export const Route = createFileRoute('/auction/$caseId')({
  loader: ({ context, params }) =>
    context.queryClient
      .ensureQueryData(auctionQuery(params.caseId))
      .catch(() => null),
  head: ({ loaderData }) => ({
    meta: pageMeta(
      'Auction | Fiduciary',
      loaderData
        ? `Successor share auction, ${loaderData.phase.toLowerCase().replace(/_/g, ' ')}, ${loaderData.bids} bids.`
        : 'Successor share auction for a wound-down agent.',
    ),
  }),
  params: { parse: (p) => ({ caseId: CaseId.parse(p.caseId) }) },
  component: AuctionPage,
})

function AuctionPage() {
  const { caseId } = Route.useParams()
  const a = useQuery(auctionQuery(caseId)).data
  const docket = hcsTopic(useQuery(booksQuery).data, 'DOCKETS')
  const live = a?.auction && a.chainId

  return (
    <div className="px-5 py-12 sm:px-8 lg:px-12 lg:py-16">
      <Reveal>
        <p className="label">Successor auction</p>
        <h1 className="display mt-3 text-5xl sm:text-6xl">Live auction</h1>
        <p className="mt-5 max-w-xl text-muted">
          A continuous clearing auction sells the successor shares of a Chapter
          11 estate. State comes from the Fiduciary API and is checked directly
          against the contract.{' '}
          <Link to="/cases/$id" params={{ id: caseId }} className="step-link">
            Open the case
          </Link>
        </p>
      </Reveal>

      <div className="mt-10 space-y-8">
        <Frame className="p-6 sm:p-8">
          <AuctionPanel caseId={caseId} />
        </Frame>
        {live && (
          <>
            <Frame className="p-6 sm:p-8">
              <h2 className="label">Read from the chain</h2>
              <div className="mt-4">
                <ClientOnly fallback={null}>
                  <AuctionChainPanel
                    chainId={a.chainId!}
                    auction={a.auction!}
                  />
                </ClientOnly>
              </div>
            </Frame>
            <ClientOnly fallback={null}>
              <BidPanel chainId={a.chainId!} auction={a.auction!} />
            </ClientOnly>
          </>
        )}
        <Frame className="p-6 sm:p-8">
          <HcsFeed feed="DOCKETS" label="Docket" topicId={docket} />
        </Frame>
      </div>
    </div>
  )
}
