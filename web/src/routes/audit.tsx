import { ClientOnly, Link, createFileRoute } from '@tanstack/react-router'
import { useQuery } from '@tanstack/react-query'
import { useState } from 'react'
import { z } from 'zod'
import { Button } from '@heroui/button'
import { Input } from '@heroui/input'
import type { PaidResult } from '@/lib/x402/flow'
import Reveal from '@/components/elements/Reveal'
import CodeBlock from '@/components/elements/CodeBlock'
import Frame from '@/components/elements/Frame'
import { config } from '@/config'
import { priceQuery } from '@/lib/api/queries'
import { describePrice } from '@/lib/prices'
import { AuditAccepted } from '@/lib/api/schemas'
import PaidAction from '@/components/wallet/PaidAction'
import WalletPanel from '@/components/wallet/WalletPanel'
import { AuditOutcome } from '@/components/wallet/Outcomes'

export const Route = createFileRoute('/audit')({
  head: () => ({ meta: [{ title: 'Order an audit | Fiduciary' }] }),
  component: AuditPage,
})

const AccountId = z
  .string()
  .regex(/^0\.0\.(?:0|[1-9]\d{0,18})$/, 'Use the form 0.0.12345')
const Form = z.object({
  accountId: AccountId,
  ledgerTopicId: AccountId.optional(),
  endpointUrl: z
    .url({ protocol: /^https$/, error: 'Must be an https URL' })
    .max(2048)
    .optional(),
})

function PayHere({ body }: { body: z.infer<typeof Form> }) {
  const [accepted, setAccepted] = useState<z.infer<
    typeof AuditAccepted
  > | null>(null)
  const onResult = (r: PaidResult) => {
    const p = AuditAccepted.safeParse(r.data)
    if (r.ok && p.success) setAccepted(p.data)
  }
  return (
    <div className="space-y-5">
      <WalletPanel title="Pay with HashPack" />
      <Frame className="p-6 sm:p-8">
        <h2 className="label">Order this audit</h2>
        <div className="mt-4 space-y-5">
          <PaidAction
            key={JSON.stringify(body)}
            path="/audit"
            body={body}
            label="Review price"
            onResult={onResult}
          />
          {accepted && (
            <AuditOutcome auditId={accepted.auditId} account={body.accountId} />
          )}
        </div>
      </Frame>
    </div>
  )
}

const shq = (s: string) => `'${s.replace(/'/g, `'\\''`)}'`

function AuditPage() {
  const [vals, setVals] = useState({
    accountId: '',
    ledgerTopicId: '',
    endpointUrl: '',
  })
  const [errors, setErrors] = useState<Record<string, string>>({})
  const [body, setBody] = useState<z.infer<typeof Form> | null>(null)
  const price = useQuery(priceQuery('/audit'))
  const premortem = useQuery(priceQuery('/premortem'))
  const enroll = useQuery(priceQuery('/chapter/enroll'))
  // Any case id matches the catalog's claims template; prices come from the catalog, not a probe.
  const claim = useQuery(priceQuery('/chapter/cases/any/claims'))

  const submit = (e: React.FormEvent) => {
    e.preventDefault()
    const parsed = Form.safeParse({
      accountId: vals.accountId.trim(),
      ledgerTopicId: vals.ledgerTopicId.trim() || undefined,
      endpointUrl: vals.endpointUrl.trim() || undefined,
    })
    if (!parsed.success) {
      const next: Record<string, string> = {}
      for (const i of parsed.error.issues) next[String(i.path[0])] = i.message
      setErrors(next)
      setBody(null)
      return
    }
    setErrors({})
    setBody(parsed.data)
  }

  const field = (k: keyof typeof vals) => ({
    value: vals[k],
    onValueChange: (v: string) => setVals((s) => ({ ...s, [k]: v })),
    isInvalid: !!errors[k],
    errorMessage: errors[k],
  })

  const curl = body
    ? `curl -i -X POST ${config.apiUrl}/audit \\\n  -H 'content-type: application/json' \\\n  -d ${shq(JSON.stringify(body))}`
    : ''
  const plugin = body
    ? `fiduciary_request_audit_tool({ accountId: ${JSON.stringify(body.accountId)}${body.ledgerTopicId ? `, ledgerTopicId: ${JSON.stringify(body.ledgerTopicId)}` : ''}${body.endpointUrl ? `, endpointUrl: ${JSON.stringify(body.endpointUrl)}` : ''} })`
    : ''

  const inputClass = {
    inputWrapper:
      'rounded-[14px] border border-control bg-ink data-[hover=true]:bg-ink',
    label: 'label pb-2',
  }

  return (
    <div className="px-5 py-12 sm:px-8 lg:px-12 lg:py-16">
      <Reveal>
        <p className="label">Audit</p>
        <h1 className="display mt-3 text-5xl sm:text-6xl">Order an audit</h1>
        <p className="mt-5 max-w-xl text-muted">
          An audit rebuilds an agent&apos;s books from the chain and publishes
          an opinion. Agents pay for it themselves over x402. You can also pay
          from your own HashPack wallet here: the page shows the exact transfer
          and your wallet signs it.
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
              description="The agent's own fiduciary.ledger/1 topic, if it keeps one."
              variant="bordered"
              radius="lg"
              autoComplete="off"
              spellCheck="false"
              classNames={inputClass}
            />
            <Input
              {...field('endpointUrl')}
              label="Paid endpoint (optional)"
              labelPlacement="outside"
              placeholder="https://agent.example/api"
              description="Fiduciary buys once from it to confirm the service is delivered."
              variant="bordered"
              radius="lg"
              type="url"
              autoComplete="off"
              spellCheck="false"
              classNames={inputClass}
            />
            <div className="flex flex-wrap items-center gap-4 pt-1">
              <Button
                type="submit"
                color="primary"
                radius="full"
                className="font-medium"
              >
                Prepare request
              </Button>
              <p className="fig text-sm text-muted" aria-live="polite">
                {price.isPending && 'Reading price'}
                {price.data && describePrice(price.data)}
                {price.isError && 'Price unavailable'}
              </p>
            </div>
          </form>
        </Frame>

        <div className="space-y-5">
          {body ? (
            <>
              <CodeBlock label="Agent Kit plugin" code={plugin} />
              <CodeBlock
                label="curl (unpaid probe, returns 402 with the price)"
                code={curl}
              />
              <ClientOnly fallback={null}>
                <PayHere body={body} />
              </ClientOnly>
              <p className="text-sm text-muted">
                Already audited?{' '}
                <Link
                  to="/opinion/$account"
                  params={{ account: body.accountId }}
                  className="step-link"
                >
                  Read the latest opinion for {body.accountId}
                </Link>
                .
              </p>
            </>
          ) : (
            <div className="flex min-h-48 items-start rounded-[32px] border border-dashed border-line-strong p-6 text-sm text-muted">
              Fill in the account and the request will appear here, ready to
              copy.
            </div>
          )}
        </div>
      </div>

      <section className="mt-16" aria-labelledby="plugin">
        <h2 id="plugin" className="display text-3xl sm:text-4xl">
          Install the plugin
        </h2>
        <p className="mt-3 max-w-xl text-muted">
          The plugin signs the payment with your agent&apos;s own operator and
          pins Fiduciary&apos;s payee, so it never asks for a key.
        </p>
        <div className="mt-6 grid gap-5 lg:grid-cols-2">
          <CodeBlock
            label="Install"
            code={`npm install ${config.pluginPackage} @hashgraph/hedera-agent-kit @hiero-ledger/sdk@2.90.1 zod`}
          />
          <CodeBlock
            label="Register"
            code={`import { fiduciaryPlugin } from '${config.pluginPackage}'\nplugins: [...allCorePlugins, fiduciaryPlugin]`}
          />
        </div>
      </section>

      <section
        id="enroll"
        className="mt-16 scroll-mt-8"
        aria-labelledby="services"
      >
        <h2 id="services" className="display text-3xl sm:text-4xl">
          Everything else, and what it costs
        </h2>
        <ul className="mt-6 border-t border-line">
          {[
            {
              name: 'Premortem',
              tool: 'fiduciary_premortem_tool',
              note: 'Runway, cash and risk before you extend credit.',
              q: premortem,
            },
            {
              name: 'Enroll in Chapter',
              tool: 'fiduciary_enroll_living_will_tool',
              note: 'A living will that winds the agent down fairly if it fails.',
              q: enroll,
            },
            {
              name: 'File a claim',
              tool: 'fiduciary_file_claim_tool',
              note: 'Creditors file in an open case, with evidence.',
              q: claim,
            },
          ].map((s) => (
            <li
              key={s.name}
              className="grid gap-2 border-b border-line py-5 sm:grid-cols-[14rem_1fr_21rem] sm:gap-6"
            >
              <h3 className="text-fg">{s.name}</h3>
              <div>
                <p className="text-sm text-muted">{s.note}</p>
                <code className="fig mt-1 block text-xs text-muted">
                  {s.tool}
                </code>
              </div>
              <p className="fig text-sm text-fg sm:text-right">
                {s.q.data
                  ? describePrice(s.q.data)
                  : s.q.isError || s.q.fetchStatus === 'idle'
                    ? 'Price unavailable'
                    : 'Reading price'}
              </p>
            </li>
          ))}
        </ul>
      </section>
    </div>
  )
}
