import { useRef, useState } from 'react'
import { Button } from '@heroui/button'
import type { PaidResult, Quote } from '@/lib/x402/flow'
import ChainLink from '@/components/elements/ChainLink'
import { ErrorState } from '@/components/elements/QueryState'
import { useHederaWallet, walletError } from '@/hooks/useHederaWallet'
import { config } from '@/config'
import { pay, prepare, signingSummary } from '@/lib/x402/flow'
import { PaymentRefusedError } from '@/lib/x402/offer'
import { formatHbar, formatUsdMicro } from '@/utils/format'
import { hashscan } from '@/utils/hashscan'

type Phase =
  | { k: 'idle' }
  | { k: 'quoting' }
  | { k: 'confirm'; q: Quote }
  | { k: 'signing'; q: Quote }
  | { k: 'done'; q: Quote; r: PaidResult }
  | { k: 'error'; message: string; lookup?: string }

const FALLBACK = (path: string, body: unknown) =>
  `If your wallet cannot sign without sending, use the Agent Kit plugin (${config.pluginPackage}) or curl: POST ${config.apiUrl}${path} with ${JSON.stringify(body)}.`

/**
 * One paid POST from HashPack. Shows the price and the exact transfer, waits for an explicit
 * confirmation, then asks the wallet to sign only; the facilitator submits.
 */
export default function PaidAction({
  path,
  body,
  label,
  disabled,
  onResult,
}: {
  path: string
  body: unknown
  label: string
  disabled?: boolean
  onResult?: (r: PaidResult) => void
}) {
  const w = useHederaWallet()
  const [phase, setPhase] = useState<Phase>({ k: 'idle' })
  const inflight = useRef(false)

  const quote = async () => {
    if (!w.account || inflight.current) return
    inflight.current = true
    setPhase({ k: 'quoting' })
    try {
      setPhase({ k: 'confirm', q: await prepare(path, body, w.account) })
    } catch (e) {
      setPhase({
        k: 'error',
        message:
          e instanceof PaymentRefusedError
            ? e.message
            : 'Could not read the price from the API.',
      })
    } finally {
      inflight.current = false
    }
  }

  const confirm = async (q: Quote) => {
    if (!w.projectId || inflight.current) return
    inflight.current = true
    setPhase({ k: 'signing', q })
    try {
      const wc = await w.wallet()
      const r = await pay(q, (tx) => wc.signOnly(w.projectId!, tx))
      setPhase({ k: 'done', q, r })
      onResult?.(r)
    } catch (e) {
      const m = walletError(e)
      setPhase({
        k: 'error',
        message: /not supported|unsupported|method/i.test(m)
          ? `${m} ${FALLBACK(path, body)}`
          : m,
      })
    } finally {
      inflight.current = false
    }
  }

  if (phase.k === 'idle' || phase.k === 'quoting')
    return (
      <div className="space-y-3">
        <Button
          color="primary"
          radius="full"
          className="font-medium"
          isDisabled={!w.account || disabled}
          isLoading={phase.k === 'quoting'}
          onPress={() => void quote()}
        >
          {label}
        </Button>
        {!w.account && (
          <p className="text-xs text-muted">Connect a wallet first.</p>
        )}
      </div>
    )

  if (phase.k === 'error')
    return (
      <div className="space-y-3">
        <ErrorState title="Payment not made" message={phase.message} />
        <Button
          variant="bordered"
          radius="full"
          className="border-control text-fg"
          onPress={() => setPhase({ k: 'idle' })}
        >
          Start over
        </Button>
      </div>
    )

  if (phase.k === 'done') {
    const { r } = phase
    const settled = r.settlement?.success ? r.settlement.transaction : null
    return (
      <div className="space-y-3 text-sm" role="status">
        <p className="text-fg">
          {r.ok
            ? 'Paid and accepted.'
            : r.httpStatus === 402
              ? 'The payment did not go through, so nothing was charged. It may have expired while waiting for approval. Start over and approve in your wallet within three minutes.'
              : (r.error?.message ?? `The API answered ${r.httpStatus}.`)}
        </p>
        <p className="text-muted">
          Signed transfer{' '}
          <ChainLink href={hashscan.tx(r.signedTxId)}>{r.signedTxId}</ChainLink>
          {settled && settled !== r.signedTxId && (
            <>
              {' '}
              settled as{' '}
              <ChainLink href={hashscan.tx(settled)}>{settled}</ChainLink>
            </>
          )}
        </p>
        {!r.ok && !r.settlement && (
          <p className="text-muted">
            If you were charged, the transfer above shows on HashScan. This page
            never retries a payment on its own.
          </p>
        )}
      </div>
    )
  }

  const s = signingSummary(phase.q)
  const price =
    s.asset === 'USDC'
      ? `${formatUsdMicro(s.amount)} in USDC`
      : formatHbar(s.amount)
  return (
    <div className="space-y-4">
      <dl className="grid gap-px overflow-hidden rounded-2xl border border-line bg-line text-sm sm:grid-cols-2">
        {(
          [
            ['Pay', price],
            ['From', s.from],
            ['To', s.to],
            ['Fee payer (facilitator)', s.feePayer],
            ['Memo', s.memo],
            ['Valid for', s.validFor],
          ] as const
        ).map(([k, v]) => (
          <div key={k} className="bg-ink p-4">
            <dt className="label">{k}</dt>
            <dd className="fig mt-1 break-all text-fg">{v}</dd>
          </div>
        ))}
      </dl>
      <p className="text-xs text-muted">
        Your wallet signs this one transfer. It does not send it: the x402
        facilitator submits it and pays the network fee. The payee was checked
        against the Fiduciary catalog and the price against its cap.
      </p>
      <div className="flex flex-wrap gap-3">
        <Button
          color="primary"
          radius="full"
          className="font-medium"
          isLoading={phase.k === 'signing'}
          onPress={() => void confirm(phase.q)}
        >
          Confirm and sign
        </Button>
        <Button
          variant="bordered"
          radius="full"
          className="border-control text-fg"
          isDisabled={phase.k === 'signing'}
          onPress={() => setPhase({ k: 'idle' })}
        >
          Cancel
        </Button>
      </div>
    </div>
  )
}
