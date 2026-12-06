import { ClientOnly, createFileRoute } from '@tanstack/react-router'
import { useQuery } from '@tanstack/react-query'
import { useMemo, useState } from 'react'
import { z } from 'zod'
import { Button } from '@heroui/button'
import { Input } from '@heroui/input'
import type {EnrollConfig} from '@/components/wallet/EnrollWizard';
import Reveal from '@/components/elements/Reveal'
import Frame from '@/components/elements/Frame'
import EnrollWizard from '@/components/wallet/EnrollWizard'
import WalletPanel from '@/components/wallet/WalletPanel'
import { fieldErrors, inputClass } from '@/components/wallet/fields'
import { useHederaWallet } from '@/hooks/useHederaWallet'
import { booksQuery, priceQuery } from '@/lib/api/queries'
import { hcsTopic } from '@/lib/api/schemas'
import { AGENT_ID } from '@/lib/evm/erc8004'
import { getTopic } from '@/lib/mirror/client'
import { toAtomic } from '@/lib/units'
import { describePrice } from '@/lib/prices'

export const Route = createFileRoute('/enroll')({
  head: () => ({ meta: [{ title: 'Enroll in Chapter | Fiduciary' }] }),
  component: EnrollPage,
})

const Form = z.object({
  agentId: z.string().regex(AGENT_ID, 'Use the ERC-8004 agent number'),
  hbar: z.string().transform((v, ctx) => {
    if (v.trim() === '') return 0n
    const a = toAtomic(v, 8)
    if (!a)
      ctx.addIssue({
        code: 'custom',
        message: 'Enter a positive HBAR amount, up to 8 decimals',
      })
    return BigInt(a ?? 0)
  }),
  usdc: z.string().transform((v, ctx) => {
    if (v.trim() === '') return 0n
    const a = toAtomic(v, 6)
    if (!a)
      ctx.addIssue({
        code: 'custom',
        message: 'Enter a positive USDC amount, up to 6 decimals',
      })
    return BigInt(a ?? 0)
  }),
  ledgerTopicId: z
    .string()
    .regex(/^0\.0\.(?:0|[1-9]\d{0,18})$/, 'Use the form 0.0.12345'),
})

function EnrollPage() {
  const price = useQuery(priceQuery('/chapter/enroll'))
  return (
    <div className="px-5 py-12 sm:px-8 lg:px-12 lg:py-16">
      <Reveal>
        <p className="label">Chapter</p>
        <h1 className="display mt-3 text-5xl sm:text-6xl">Enroll an agent</h1>
        <p className="mt-5 max-w-xl text-muted">
          A living will: if the agent fails, the trustee winds it down by a
          fixed waterfall. The connected account is the agent account. You cap
          what the trustee may draw, approve the trustee on the agent&apos;s
          identity, record consent, and pay the fee.
          {price.data && <> The fee is {describePrice(price.data)}.</>}
        </p>
      </Reveal>
      <div className="mt-10">
        <ClientOnly fallback={null}>
          <Wizard />
        </ClientOnly>
      </div>
    </div>
  )
}

function Wizard() {
  const w = useHederaWallet()
  const books = useQuery(booksQuery)
  const [vals, setVals] = useState({
    agentId: '',
    hbar: '',
    usdc: '',
    ledgerTopicId: '',
  })
  const [errors, setErrors] = useState<Record<string, string>>({})
  const [parsed, setParsed] = useState<z.infer<typeof Form> | null>(null)

  const topic = useQuery({
    queryKey: ['topic-check', parsed?.ledgerTopicId],
    enabled: !!parsed,
    queryFn: () => getTopic(parsed!.ledgerTopicId),
    retry: false,
  })
  const topicProblem = !parsed
    ? null
    : topic.isError
      ? `Ledger topic ${parsed.ledgerTopicId} was not found.`
      : topic.data && !topic.data.submit_key
        ? 'The ledger topic has no submit key, so anyone could write the agent books. Enrollment needs a keyed topic.'
        : null

  const cfg = useMemo<EnrollConfig | null>(() => {
    const trustee = books.data?.accounts.trustee
    if (!w.account || !parsed || !trustee || topicProblem || !topic.data)
      return null
    return {
      account: w.account,
      agentId: parsed.agentId,
      trustee,
      consentTopic: hcsTopic(books.data, 'CONSENT'),
      hbarWanted: parsed.hbar,
      usdcWanted: parsed.usdc,
      ledgerTopicId: parsed.ledgerTopicId,
    }
  }, [w.account, parsed, books.data, topicProblem, topic.data])

  const submit = (e: React.FormEvent) => {
    e.preventDefault()
    const r = Form.safeParse(vals)
    if (!r.success) {
      setErrors(fieldErrors(r.error))
      setParsed(null)
      return
    }
    if (r.data.hbar === 0n && r.data.usdc === 0n) {
      setErrors({ hbar: 'Set at least one allowance above zero' })
      setParsed(null)
      return
    }
    setErrors({})
    setParsed(r.data)
  }
  const bind = (k: keyof typeof vals) => ({
    value: vals[k],
    onValueChange: (v: string) => {
      setVals((s) => ({ ...s, [k]: v }))
      setParsed(null)
    },
    isInvalid: !!errors[k],
    errorMessage: errors[k],
  })

  return (
    <div className="grid gap-8 lg:grid-cols-[1fr_1.2fr]">
      <div className="space-y-5">
        <WalletPanel title="1. Connect the agent account" />
        <Frame className="p-6 sm:p-8">
          <form onSubmit={submit} noValidate className="flex flex-col gap-9">
            <Input
              {...bind('agentId')}
              label="ERC-8004 agent number"
              labelPlacement="outside"
              placeholder="245"
              isRequired
              variant="bordered"
              radius="lg"
              autoComplete="off"
              classNames={inputClass}
            />
            <Input
              {...bind('hbar')}
              label="HBAR the trustee may draw"
              labelPlacement="outside"
              placeholder="100"
              inputMode="decimal"
              description="A cap. The trustee can never take more than this."
              variant="bordered"
              radius="lg"
              autoComplete="off"
              classNames={inputClass}
            />
            <Input
              {...bind('usdc')}
              label="USDC the trustee may draw (optional)"
              labelPlacement="outside"
              placeholder="0"
              inputMode="decimal"
              variant="bordered"
              radius="lg"
              autoComplete="off"
              classNames={inputClass}
            />
            <Input
              {...bind('ledgerTopicId')}
              label="Ledger topic"
              labelPlacement="outside"
              placeholder="0.0.12345"
              isRequired
              description="The agent's own fiduciary.ledger/1 topic, with a submit key."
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
                isDisabled={!w.account}
              >
                Review the steps
              </Button>
            </div>
          </form>
          {topicProblem && (
            <p role="alert" className="mt-5 text-sm text-fg">
              {topicProblem}
            </p>
          )}
        </Frame>
      </div>
      <div>
        {cfg ? (
          <EnrollWizard
            key={JSON.stringify([
              cfg.account,
              cfg.agentId,
              cfg.hbarWanted.toString(),
              cfg.usdcWanted.toString(),
              cfg.ledgerTopicId,
            ])}
            cfg={cfg}
          />
        ) : (
          <div className="flex min-h-48 items-start rounded-3xl border border-dashed border-line-strong p-6 text-sm text-muted">
            Connect the agent account and fill in the form. The four steps
            appear here.
          </div>
        )}
      </div>
    </div>
  )
}
