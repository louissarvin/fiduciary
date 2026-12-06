import { ClientOnly, createFileRoute } from '@tanstack/react-router'
import { useQuery } from '@tanstack/react-query'
import { useState } from 'react'
import { z } from 'zod'
import { Button } from '@heroui/button'
import { Input } from '@heroui/input'
import type { PaidResult } from '@/lib/x402/flow'
import Reveal from '@/components/elements/Reveal'
import Frame from '@/components/elements/Frame'
import { Stat } from '@/components/OpinionView'
import PaidAction from '@/components/wallet/PaidAction'
import WalletPanel from '@/components/wallet/WalletPanel'
import { fieldErrors, inputClass } from '@/components/wallet/fields'
import { priceQuery } from '@/lib/api/queries'
import { Premortem } from '@/lib/api/schemas'
import { describePrice } from '@/lib/prices'
import { formatHbar, formatUsdMicro, humanize } from '@/utils/format'

export const Route = createFileRoute('/premortem')({
  head: () => ({ meta: [{ title: 'Premortem | Fiduciary' }] }),
  component: PremortemPage,
})

const AccountId = z
  .string()
  .regex(/^0\.0\.(?:0|[1-9]\d{0,18})$/, 'Use the form 0.0.12345')
const Form = z.object({
  accountId: AccountId,
  ledgerTopicId: AccountId.optional(),
})

function PremortemPage() {
  const [vals, setVals] = useState({ accountId: '', ledgerTopicId: '' })
  const [errors, setErrors] = useState<Record<string, string>>({})
  const [body, setBody] = useState<z.infer<typeof Form> | null>(null)
  const [result, setResult] = useState<Premortem | null>(null)
  const price = useQuery(priceQuery('/premortem'))

  const submit = (e: React.FormEvent) => {
    e.preventDefault()
    setResult(null)
    const parsed = Form.safeParse({
      accountId: vals.accountId.trim(),
      ledgerTopicId: vals.ledgerTopicId.trim() || undefined,
    })
    if (!parsed.success) {
      setErrors(fieldErrors(parsed.error))
      setBody(null)
      return
    }
    setErrors({})
    setBody(parsed.data)
  }
  const field = (k: keyof typeof vals) => ({
    value: vals[k],
    onValueChange: (v: string) => {
      setVals((s) => ({ ...s, [k]: v }))
      setBody(null)
    },
    isInvalid: !!errors[k],
    errorMessage: errors[k],
  })
  const onResult = (r: PaidResult) => {
    const p = Premortem.safeParse(r.data)
    if (r.ok && p.success) setResult(p.data)
  }

  return (
    <div className="px-5 py-12 sm:px-8 lg:px-12 lg:py-16">
      <Reveal>
        <p className="label">Premortem</p>
        <h1 className="display mt-3 text-5xl sm:text-6xl">
          How long can it last
        </h1>
        <p className="mt-5 max-w-xl text-muted">
          Runway, prepaid liabilities and payables for any agent, before you
          extend it credit.
          {price.data && <> It costs {describePrice(price.data)}.</>}
        </p>
      </Reveal>

      <div className="mt-10 grid gap-8 lg:grid-cols-[1fr_1.1fr]">
        <Frame className="p-6 sm:p-8">
          <form onSubmit={submit} noValidate className="flex flex-col gap-9">
            <Input
              {...field('accountId')}
              label="Agent account"
              labelPlacement="outside"
              placeholder="0.0.12345"
              isRequired
              variant="bordered"
              radius="lg"
              autoComplete="off"
              spellCheck="false"
              classNames={inputClass}
            />
            <Input
              {...field('ledgerTopicId')}
              label="Ledger topic (optional)"
              labelPlacement="outside"
              placeholder="0.0.67890"
              description="Without one, the premortem uses the enrolled ledger or the trailing on-chain flows."
              variant="bordered"
              radius="lg"
              autoComplete="off"
              spellCheck="false"
              classNames={inputClass}
            />
            <div>
              <Button
                type="submit"
                color="primary"
                radius="full"
                className="font-medium"
              >
                Prepare premortem
              </Button>
            </div>
          </form>
        </Frame>

        <ClientOnly fallback={null}>
          <div className="space-y-5">
            <WalletPanel title="Pay with HashPack" />
            {body && (
              <Frame className="p-6 sm:p-8">
                <h2 className="label">Buy for {body.accountId}</h2>
                <div className="mt-4">
                  <PaidAction
                    key={JSON.stringify(body)}
                    path="/premortem"
                    body={body}
                    label="Review price"
                    onResult={onResult}
                  />
                </div>
              </Frame>
            )}
            {result && <PremortemResult p={result} />}
          </div>
        </ClientOnly>
      </div>
    </div>
  )
}

function PremortemResult({ p }: { p: Premortem }) {
  const money = (v: string | number | null | undefined) =>
    p.asset === 'HBAR' ? formatHbar(v) : formatUsdMicro(v)
  return (
    <Frame className="p-6 sm:p-8" aria-live="polite">
      <h2 className="label">Result for {p.accountId}</h2>
      <dl className="mt-4 grid grid-cols-2 gap-px overflow-hidden rounded-2xl border border-line bg-line sm:grid-cols-3">
        <Stat
          label="Risk"
          value={
            <span className="text-base">{humanize(p.risk ?? 'unknown')}</span>
          }
        />
        <Stat
          label="Runway"
          value={
            p.runwayHours == null
              ? 'n/a'
              : // Agents report a huge sentinel (1,000,000 h) when nothing is spending yet.
                p.runwayHours >= 100_000
                ? 'no spending yet'
                : `${p.runwayHours.toFixed(1)} h`
          }
        />
        <Stat
          label="Basis"
          value={
            <span className="text-base">{humanize(p.basis ?? 'unknown')}</span>
          }
        />
        <Stat label="Cash" value={money(p.cash)} />
        <Stat label="Free cash" value={money(p.freeCash)} />
        <Stat label="Prepaid liability" value={money(p.prepaidLiability)} />
      </dl>
      <p className="mt-4 text-xs text-muted">
        Reference {p.premortemId}. This reply is not stored by the API; keep it
        if you need it.
      </p>
    </Frame>
  )
}
