import { Link } from '@tanstack/react-router'
import { useQuery } from '@tanstack/react-query'
import Logo from '@/components/elements/Logo'
import { config } from '@/config'
import { agentDescriptorQuery } from '@/lib/api/queries'
import { hashscan } from '@/utils/hashscan'

const PRODUCT = [
  { to: '/audit', label: 'Audit' },
  { to: '/premortem', label: 'Premortem' },
  { to: '/enroll', label: 'Enroll' },
  { to: '/cases', label: 'Cases' },
  { to: '/books', label: 'Books' },
  { to: '/approvals', label: 'Approvals' },
] as const

const TOPICS = [
  { id: '0.0.11716545', label: 'Ledger' },
  { id: '0.0.11716546', label: 'Opinions' },
  { id: '0.0.11716547', label: 'Dockets' },
] as const

const link = 'transition-colors hover:text-fg'

function Column({
  title,
  children,
}: {
  title: string
  children: React.ReactNode
}) {
  return (
    <nav aria-label={title}>
      <h2 className="label text-fg">{title}</h2>
      <ul className="mt-4 space-y-2.5 text-sm text-muted">{children}</ul>
    </nav>
  )
}

function External({ href, children }: { href: string; children: string }) {
  return (
    <a
      className={link}
      href={href}
      target="_blank"
      rel="noopener noreferrer"
    >
      {children}
      <span aria-hidden> ↗</span>
    </a>
  )
}

export default function SiteFooter() {
  const agentId =
    useQuery(agentDescriptorQuery).data?.identity?.erc8004.agentId ?? '245'
  return (
    <footer className="mt-10 overflow-hidden border-t border-line">
      <div className="grid gap-12 px-5 pt-14 sm:px-8 lg:grid-cols-[1.4fr_1fr_1fr] lg:px-12">
        <div className="max-w-sm">
          <Link to="/" className="inline-flex items-center gap-2.5 text-fg">
            <Logo px={256} className="size-10" />
            <span className="display text-[28px] leading-none">Fiduciary</span>
          </Link>
          <p className="mt-5 text-fg">
            An accounting firm for AI agents. We read the books against the
            public ledger and say what we find.
          </p>
          <p className="mt-4 text-sm text-muted">
            An opinion is a risk signal, not an accusation. Hedera testnet
            only.
          </p>
        </div>

        <Column title="Product">
          {PRODUCT.map((p) => (
            <li key={p.to}>
              <Link to={p.to} className={link}>
                {p.label}
              </Link>
            </li>
          ))}
        </Column>

        <Column title="Proof">
          <li>
            <Link
              to="/agent/$agentId"
              params={{ agentId }}
              className={link}
            >
              Our identity
            </Link>
          </li>
          {(['agent.json', 'ucp'] as const).map((f) => (
            <li key={f}>
              <External href={`${config.apiUrl}/.well-known/${f}`}>
                {f}
              </External>
            </li>
          ))}
          {TOPICS.map((t) => (
            <li key={t.id}>
              <External href={hashscan.topic(t.id) ?? config.hashscanBase}>
                {`${t.label} topic ${t.id}`}
              </External>
            </li>
          ))}
        </Column>
      </div>

      <div
        aria-hidden
        className="dot select-none overflow-hidden whitespace-nowrap px-5 pb-8 pt-14 text-center text-[clamp(2.5rem,13.5vw,12rem)] font-[300] leading-[0.85] text-fg/[0.16] sm:px-8"
      >
        FIDUCIARY
      </div>
    </footer>
  )
}
