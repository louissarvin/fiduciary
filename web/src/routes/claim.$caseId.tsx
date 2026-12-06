import { ClientOnly, Link, createFileRoute } from '@tanstack/react-router'
import { useQuery } from '@tanstack/react-query'
import { useState } from 'react'
import { z } from 'zod'
import { Button } from '@heroui/button'
import { Input, Textarea } from '@heroui/input'
import type { PaidResult } from '@/lib/x402/flow'
import Reveal from '@/components/elements/Reveal'
import Frame from '@/components/elements/Frame'
import {
  ErrorState,
  Loading,
  errorMessage,
} from '@/components/elements/QueryState'
import StatusPill from '@/components/elements/StatusPill'
import { ClaimOutcome } from '@/components/wallet/Outcomes'
import PaidAction from '@/components/wallet/PaidAction'
import WalletPanel from '@/components/wallet/WalletPanel'
import { fieldErrors, inputClass } from '@/components/wallet/fields'
import { caseQuery } from '@/lib/api/queries'
import { ClaimAccepted } from '@/lib/api/schemas'
import { toAtomic } from '@/lib/units'
import { formatDateTime } from '@/utils/format'
import { normalizeTxId } from '@/utils/hashscan'

const CaseId = z.string().regex(/^[A-Za-z0-9_-]{1,64}$/)

export const Route = createFileRoute('/claim/$caseId')({
  head: () => ({ meta: [{ title: 'File a claim | Fiduciary' }] }),
  params: { parse: (p) => ({ caseId: CaseId.parse(p.caseId) }) },
  component: ClaimPage,
})

function ClaimPage() {
  const { caseId } = Route.useParams()
  const q = useQuery(caseQuery(caseId))
  const asset = q.data?.turnover?.ledgerAsset === 'HBAR' ? 'HBAR' : 'USDC'
  const decimals = asset === 'HBAR' ? 8 : 6
  const [vals, setVals] = useState({ amount: '', evidence: '', note: '' })
  const [errors, setErrors] = useState<Record<string, string>>({})
  const [body, setBody] = useState<{
    amount: string
    evidenceTxIds: Array<string>
    note?: string
  } | null>(null)
  const [claimId, setClaimId] = useState<string | null>(null)

  const submit = (e: React.FormEvent) => {
    e.preventDefault()
    const Form = z.object({
      amount: z.string().transform((v, ctx) => {
        const a = toAtomic(v, decimals)
        if (!a)
          ctx.addIssue({
            code: 'custom',
            message: `Enter a positive ${asset} amount, up to ${decimals} decimals`,
          })
        return a ?? ''
      }),
      evidenceTxIds: z
        .array(
          z
            .string()
            .refine(
              (t) => normalizeTxId(t) !== null,
              'Not a Hedera transaction id',
            ),
        )
        .max(10, 'At most 10 transactions'),
      note: z.string().max(500, 'At most 500 characters').optional(),
    })
    const parsed = Form.safeParse({
      amount: vals.amount,
      evidenceTxIds: vals.evidence.split(/[\s,]+/).filter(Boolean),
      note: vals.note.trim() || undefined,
    })
    setClaimId(null)
    if (!parsed.success) {
      setErrors(fieldErrors(parsed.error))
      setBody(null)
      return
    }
    setErrors({})
    setBody(parsed.data)
  }
  const bind = (k: keyof typeof vals) => ({
    value: vals[k],
    onValueChange: (v: string) => {
      setVals((s) => ({ ...s, [k]: v }))
      setBody(null)
    },
    isInvalid: !!errors[k === 'evidence' ? 'evidenceTxIds' : k],
    errorMessage: errors[k === 'evidence' ? 'evidenceTxIds' : k],
  })
  const onResult = (r: PaidResult) => {
    const p = ClaimAccepted.safeParse(r.data)
    if (r.ok && p.success) setClaimId(p.data.claimId)
  }

  const open =
    q.data?.status === 'CLAIMS' &&
    !!q.data.claimsCloseAt &&
    new Date(q.data.claimsCloseAt) > new Date()

  return (
    <div className="px-5 py-12 sm:px-8 lg:px-12 lg:py-16">
      <Reveal>
        <p className="label">Claim</p>
        <h1 className="display mt-3 text-5xl sm:text-6xl">File a claim</h1>
        <p className="mt-5 max-w-xl text-muted">
          Creditors file in an open case with evidence. The trustee rules on
          each claim and pays by a fixed waterfall.{' '}
          <Link to="/cases/$id" params={{ id: caseId }} className="step-link">
            Open the case
          </Link>
        </p>
      </Reveal>

      <div className="mt-10">
        {q.isPending && <Loading rows={2} label="Loading case" />}
        {q.isError && (
          <ErrorState
            message={errorMessage(q.error)}
            onRetry={() => void q.refetch()}
          />
        )}
        {q.data && (
          <div className="grid gap-8 lg:grid-cols-[1fr_1.1fr]">
            <Frame className="p-6 sm:p-8">
              <p className="flex flex-wrap items-center gap-3 text-sm text-muted">
                <StatusPill status={q.data.status} />
                {open
                  ? `Claims close ${formatDateTime(q.data.claimsCloseAt)}`
                  : 'This case is not accepting claims.'}
              </p>
              <form
                onSubmit={submit}
                noValidate
                className="mt-8 flex flex-col gap-9"
              >
                <Input
                  {...bind('amount')}
                  label={`Amount owed in ${asset}`}
                  labelPlacement="outside"
                  placeholder="0.00"
                  inputMode="decimal"
                  isRequired
                  variant="bordered"
                  radius="lg"
                  autoComplete="off"
                  classNames={inputClass}
                />
                <Textarea
                  {...bind('evidence')}
                  label="Evidence transactions"
                  labelPlacement="outside"
                  placeholder="0.0.1234@1700000000.000000000"
                  description="Hedera transaction ids that show what you are owed, separated by spaces."
                  variant="bordered"
                  radius="lg"
                  spellCheck="false"
                  classNames={inputClass}
                />
                <Textarea
                  {...bind('note')}
                  label="Note (optional)"
                  labelPlacement="outside"
                  variant="bordered"
                  radius="lg"
                  maxLength={500}
                  classNames={inputClass}
                />
                <div>
                  <Button
                    type="submit"
                    color="primary"
                    radius="full"
                    className="font-medium"
                    isDisabled={!open}
                  >
                    Prepare claim
                  </Button>
                </div>
              </form>
            </Frame>
            <ClientOnly fallback={null}>
              <div className="space-y-5">
                <WalletPanel title="Pay with HashPack" />
                {body && (
                  <Frame className="p-6 sm:p-8">
                    <h2 className="label">Submit</h2>
                    <div className="mt-4 space-y-5">
                      <PaidAction
                        key={JSON.stringify(body)}
                        path={`/chapter/cases/${encodeURIComponent(caseId)}/claims`}
                        body={body}
                        label="Review price"
                        onResult={onResult}
                      />
                      {claimId && (
                        <ClaimOutcome caseId={caseId} claimId={claimId} />
                      )}
                    </div>
                  </Frame>
                )}
              </div>
            </ClientOnly>
          </div>
        )}
      </div>
    </div>
  )
}
