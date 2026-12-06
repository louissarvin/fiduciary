import { useQuery } from '@tanstack/react-query'
import type { Feed } from '@/lib/mirror/hcs'
import ChainLink from '@/components/elements/ChainLink'
import {
  ErrorState,
  Loading,
  errorMessage,
} from '@/components/elements/QueryState'
import { feedQuery } from '@/lib/mirror/hcs'
import { formatDateTime, humanize } from '@/utils/format'
import { hashscan } from '@/utils/hashscan'

/** Newest-first live timeline of one HCS topic, read straight from the mirror node. All values render as text. */
export default function HcsFeed({
  feed,
  topicId,
  label,
}: {
  feed: Feed
  topicId: string | null | undefined
  label: string
}) {
  const q = useQuery(feedQuery(feed, topicId))
  return (
    <section aria-label={label}>
      <div className="flex items-baseline justify-between gap-4">
        <h3 className="label">{label}</h3>
        {topicId && (
          <ChainLink href={hashscan.topic(topicId)} className="text-xs">
            {topicId}
          </ChainLink>
        )}
      </div>
      {!topicId && (
        <p className="mt-3 text-sm text-muted">Topic not configured.</p>
      )}
      {q.isPending && topicId && (
        <div className="mt-3">
          <Loading rows={3} label={`Loading ${label}`} />
        </div>
      )}
      {q.isError && (
        <div className="mt-3">
          <ErrorState
            message={errorMessage(q.error)}
            onRetry={() => void q.refetch()}
          />
        </div>
      )}
      {q.data && (
        <ol className="mt-3 border-t border-line">
          {q.data.slice(0, 8).map((e) => (
            <li key={e.seq} className="border-b border-line py-3">
              <p className="flex flex-wrap items-baseline justify-between gap-x-4 text-sm">
                <span className="text-fg">{humanize(e.title)}</span>
                <span className="fig text-xs text-muted">
                  {topicId && hashscan.message(topicId, e.ts) ? (
                    <ChainLink href={hashscan.message(topicId, e.ts)}>
                      #{e.seq}
                    </ChainLink>
                  ) : (
                    `#${e.seq}`
                  )}{' '}
                  {formatDateTime(e.at)}
                </span>
              </p>
              {e.facts.length > 0 && (
                <p className="fig mt-1 wrap-break-word text-xs text-muted">
                  {e.facts.map(([k, v]) => `${k} ${v}`).join('  ')}
                </p>
              )}
            </li>
          ))}
        </ol>
      )}
    </section>
  )
}
