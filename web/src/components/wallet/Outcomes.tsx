import { Link } from '@tanstack/react-router'
import { useQuery } from '@tanstack/react-query'
import StatusPill from '@/components/elements/StatusPill'
import { auditLiveQuery, caseQuery, enrollmentQuery } from '@/lib/api/queries'

/** Live status of a just-paid audit. The row exists once the API accepted the payment. */
export function AuditOutcome({
  auditId,
  account,
}: {
  auditId: string
  account: string
}) {
  const q = useQuery(auditLiveQuery(auditId))
  return (
    <div className="space-y-2 text-sm" role="status" aria-live="polite">
      <p className="text-muted">
        Audit <code className="fig text-fg">{auditId}</code>{' '}
        {q.data ? <StatusPill status={q.data.status} /> : 'is being queued'}
      </p>
      {q.data?.opinion && (
        <p className="text-fg">
          Opinion: {q.data.opinion.toLowerCase()}.{' '}
          <Link
            to="/opinion/$account"
            params={{ account }}
            className="step-link"
          >
            Read the opinion
          </Link>
        </p>
      )}
    </div>
  )
}

/** A paid claim shows on the case once settlement promotes it from pending. */
export function ClaimOutcome({
  caseId,
  claimId,
}: {
  caseId: string
  claimId: string
}) {
  const q = useQuery({ ...caseQuery(caseId), refetchInterval: 5_000 })
  const claim = q.data?.claims.find((c) => c.id === claimId)
  return (
    <p className="text-sm text-muted" role="status" aria-live="polite">
      Claim <code className="fig text-fg">{claimId}</code>{' '}
      {claim ? (
        <>
          <StatusPill status={claim.status} />{' '}
          <Link to="/cases/$id" params={{ id: caseId }} className="step-link">
            See it on the docket
          </Link>
        </>
      ) : (
        'is waiting for the payment to settle'
      )}
    </p>
  )
}

export function EnrollOutcome({ account }: { account: string }) {
  const q = useQuery(enrollmentQuery(account, true))
  // No row until the paid request lands, so before paying there is nothing to report.
  if (!q.data) return null
  return (
    <p className="text-sm text-muted" role="status" aria-live="polite">
      Enrollment for {account} <StatusPill status={q.data.status} />
    </p>
  )
}
