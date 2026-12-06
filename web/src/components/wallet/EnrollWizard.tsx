import { useState } from 'react'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { getBytes } from 'ethers'
import { Button } from '@heroui/button'
import type { EnrollInputs } from '@/lib/enroll/facts'
import type { Step, StepId } from '@/lib/enroll/plan'
import ChainLink from '@/components/elements/ChainLink'
import Frame from '@/components/elements/Frame'
import {
  ErrorState,
  Loading,
  errorMessage,
} from '@/components/elements/QueryState'
import { EnrollOutcome } from '@/components/wallet/Outcomes'
import PaidAction from '@/components/wallet/PaidAction'
import { useHederaWallet, walletError } from '@/hooks/useHederaWallet'
import { HEDERA } from '@/lib/chains'
import { identityInterface } from '@/lib/evm/erc8004'
import { enrollFactsQuery } from '@/lib/enroll/facts'
import { allDone, consentBody, planEnroll } from '@/lib/enroll/plan'
import { contractIdByEvm } from '@/lib/mirror/client'
import { fromAtomic } from '@/lib/units'
import { formatHbar } from '@/utils/format'
import { hashscan } from '@/utils/hashscan'

const TITLE: Record<StepId, string> = {
  ALLOWANCE: '1. Let the trustee draw from your account',
  IDENTITY_APPROVE: '2. Approve the trustee on your ERC-8004 identity',
  CONSENT: '3. Record the owner consent',
  PAY: '4. Pay the enrollment fee',
}
const ENROLL_PATH = '/chapter/enroll'

export type EnrollConfig = EnrollInputs & { ledgerTopicId: string }

/** Four steps, each verified on chain before the next unlocks. Every signature is shown first. */
export default function EnrollWizard({ cfg }: { cfg: EnrollConfig }) {
  const w = useHederaWallet()
  const qc = useQueryClient()
  const facts = useQuery(enrollFactsQuery(cfg))
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [sent, setSent] = useState<Partial<Record<StepId, string>>>({})

  if (facts.isPending) return <Loading rows={3} label="Reading chain state" />
  if (facts.isError)
    return (
      <ErrorState
        message={errorMessage(facts.error)}
        onRetry={() => void facts.refetch()}
      />
    )
  const f = facts.data
  if ('missingAgent' in f)
    return (
      <ErrorState
        title="Unknown identity"
        message={`ERC-8004 agent ${cfg.agentId} does not exist on the Hedera identity registry.`}
      />
    )

  const steps = planEnroll(f)
  const run = async (
    id: StepId,
    fn: () => Promise<{ txId: string; status: string }>,
  ) => {
    setBusy(true)
    setError(null)
    try {
      const r = await fn()
      if (r.status !== 'SUCCESS')
        throw new Error(`The network answered ${r.status}.`)
      setSent((s) => ({ ...s, [id]: r.txId }))
      // The mirror lags the consensus by a few seconds; the facts poll picks it up.
      await qc.invalidateQueries({ queryKey: ['enroll-facts'] })
    } catch (e) {
      setError(walletError(e))
    } finally {
      setBusy(false)
    }
  }

  const act = (s: Step) => {
    if (!w.projectId) return null
    const pid = w.projectId
    const sign = (onPress: () => void) => (
      <Button
        color="primary"
        radius="full"
        className="mt-4 font-medium"
        isLoading={busy}
        onPress={onPress}
      >
        Sign in HashPack
      </Button>
    )
    if (s.id === 'ALLOWANCE')
      return (
        <>
          <Lines
            rows={[
              ['Transaction', 'AccountAllowanceApprove'],
              ['Owner', cfg.account],
              ['Spender (trustee)', cfg.trustee],
              ...(cfg.hbarWanted > 0n
                ? [
                    [
                      'HBAR cap',
                      `${fromAtomic(cfg.hbarWanted, 8)} HBAR (${cfg.hbarWanted} tinybar)`,
                    ] as const,
                  ]
                : []),
              ...(cfg.usdcWanted > 0n
                ? [
                    [
                      'USDC cap',
                      `${fromAtomic(cfg.usdcWanted, 6)} USDC (${cfg.usdcWanted} atomic)`,
                    ] as const,
                  ]
                : []),
            ]}
          />
          {sign(
            () =>
              void run('ALLOWANCE', async () => {
                const wc = await w.wallet()
                return wc.approveAllowance(pid, {
                  owner: cfg.account,
                  spender: cfg.trustee,
                  hbarTinybar: cfg.hbarWanted > 0n ? cfg.hbarWanted : undefined,
                  token:
                    cfg.usdcWanted > 0n
                      ? { id: HEDERA.usdcTokenId, atomic: cfg.usdcWanted }
                      : undefined,
                })
              }),
          )}
        </>
      )
    if (s.id === 'IDENTITY_APPROVE')
      return (
        <>
          <Lines
            rows={[
              ['Transaction', 'ContractExecute'],
              ['Contract (identity registry)', HEDERA.identityRegistry],
              ['Call', `approve(${f.trusteeEvm}, ${cfg.agentId})`],
            ]}
          />
          {sign(
            () =>
              void run('IDENTITY_APPROVE', async () => {
                const wc = await w.wallet()
                const contractId = await contractIdByEvm(
                  HEDERA.identityRegistry,
                )
                const data = identityInterface().encodeFunctionData('approve', [
                  f.trusteeEvm,
                  BigInt(cfg.agentId),
                ])
                return wc.callContract(pid, contractId, getBytes(data), 150_000)
              }),
          )}
        </>
      )
    if (s.id === 'CONSENT') {
      const msg = JSON.stringify(consentBody(cfg.account, cfg.agentId))
      return (
        <>
          <Lines
            rows={[
              ['Transaction', 'TopicMessageSubmit'],
              ['Topic (CONSENT)', cfg.consentTopic ?? 'not configured'],
              ['Message', msg],
            ]}
          />
          {cfg.consentTopic &&
            sign(
              () =>
                void run('CONSENT', async () =>
                  (await w.wallet()).submitTopicMessage(
                    pid,
                    cfg.consentTopic!,
                    msg,
                  ),
                ),
            )}
        </>
      )
    }
    return (
      <div className="mt-4 space-y-4">
        <PaidAction
          path={ENROLL_PATH}
          label="Review price"
          body={{
            accountId: cfg.account,
            agentId: cfg.agentId,
            hbarAllowanceTinybars: cfg.hbarWanted.toString(),
            usdcAllowanceAtomic: cfg.usdcWanted.toString(),
            ledgerTopicId: cfg.ledgerTopicId,
          }}
        />
        <EnrollOutcome account={cfg.account} />
      </div>
    )
  }

  return (
    <Frame className="p-6 sm:p-8">
      <ol className="space-y-6">
        {steps.map((s) => (
          <li
            key={s.id}
            className="border-b border-line pb-6 last:border-b-0 last:pb-0"
          >
            <p className="flex flex-wrap items-baseline justify-between gap-3">
              <span
                className={s.state === 'current' ? 'text-fg' : 'text-muted'}
              >
                {TITLE[s.id]}
              </span>
              <span className="label">
                {s.state === 'skipped'
                  ? 'not needed'
                  : s.state === 'blocked'
                    ? 'needs the owner'
                    : s.state}
              </span>
            </p>
            {s.reason && <p className="mt-2 text-sm text-muted">{s.reason}</p>}
            {s.state === 'current' && act(s)}
            {sent[s.id] && (
              <p className="mt-3 text-xs">
                <ChainLink href={hashscan.tx(sent[s.id]!)}>
                  {sent[s.id]}
                </ChainLink>
              </p>
            )}
          </li>
        ))}
      </ol>
      {error && (
        <p role="alert" className="mt-5 text-sm text-fg">
          {error}
        </p>
      )}
      {allDone(steps) && (
        <p role="status" className="mt-5 text-sm text-fg">
          Enrolled. Heartbeats and the living will are now in force.
        </p>
      )}
      <p className="mt-5 text-xs text-muted">
        HBAR allowance now granted: {formatHbar(f.hbarGranted.toString())}.
      </p>
    </Frame>
  )
}

function Lines({ rows }: { rows: ReadonlyArray<readonly [string, string]> }) {
  return (
    <dl className="fig mt-3 space-y-1 text-xs text-muted">
      {rows.map(([k, v]) => (
        <div key={k} className="break-all">
          <dt className="inline">{k}: </dt>
          <dd className="inline text-fg/90">{v}</dd>
        </div>
      ))}
    </dl>
  )
}
