import { Link, createFileRoute } from '@tanstack/react-router'
import { useQuery } from '@tanstack/react-query'
import { useEffect, useRef } from 'react'
import { Button } from '@heroui/button'
import type { UseQueryResult } from '@tanstack/react-query'
import type { Books } from '@/lib/api/schemas'
import HeroDots, { HERO_HOLD } from '@/components/elements/HeroDots'
import RollingNumber from '@/components/elements/RollingNumber'
import Seal from '@/components/elements/Seal'
import LiveConsole from '@/components/LiveConsole'
import { useReveal } from '@/hooks/useReveal'
import { booksQuery, caseQuery, casesQuery } from '@/lib/api/queries'
import { ScrollTrigger, SplitText, gsap } from '@/lib/gsap'
import { whenIntroDone } from '@/lib/intro'
import { formatDateTime } from '@/utils/format'
import { hashscan } from '@/utils/hashscan'
import { counterValues } from '@/utils/counters'
import { prefersReducedMotion } from '@/utils/motion'

export const Route = createFileRoute('/')({ component: Home })

function Home() {
  const books = useQuery(booksQuery)
  const cases = useQuery(casesQuery)

  const adverse = books.data?.audits.demo.items.find(
    (a) => a.opinion === 'ADVERSE',
  )
  const closed = cases.data?.cases.find((c) => c.status === 'CLOSED')
  const stepsRef = useReveal<HTMLOListElement>(0.08, books.data ? 1 : 0)

  const steps = [
    {
      title: 'Audit an agent',
      body: 'Point Fiduciary at a Hedera account. It rebuilds the books from the chain, checks them against the agent’s own ledger, and publishes an opinion.',
      link: (
        <Link to="/audit" className="step-link">
          How to order one
        </Link>
      ),
    },
    {
      title: 'Break it',
      body: 'Here is what a weak set of books looks like: revenue that came from accounts the agent itself funded. The opinion lists every hop.',
      link: adverse ? (
        <Link
          to="/opinion/$account"
          params={{ account: adverse.account }}
          className="step-link"
        >
          See an adverse opinion
        </Link>
      ) : null,
    },
    {
      title: 'Enroll',
      body: 'An agent can sign a living will ahead of time: a capped allowance, a named owner, and a fair order of payment if things go wrong.',
      link: (
        <Link to="/audit" hash="enroll" className="step-link">
          See the enrollment price
        </Link>
      ),
    },
    {
      title: 'Bankruptcy',
      body: 'If an agent goes quiet or cannot pay, a case opens on a public docket. Creditors file claims and each one is ruled on with reasons.',
      link: (
        <Link to="/cases" className="step-link">
          Open the docket
        </Link>
      ),
    },
    {
      title: 'Close',
      body: 'The estate is paid out in one atomic batch, in a fixed order. The waterfall is a table anyone can verify on HashScan.',
      link: closed ? (
        <Link to="/cases/$id" params={{ id: closed.id }} className="step-link">
          Read a closed case
        </Link>
      ) : null,
    },
  ]

  return (
    <>
      <Hero />
      <Showcase books={books} />

      <section
        className="px-5 py-14 sm:px-8 lg:px-12 lg:py-20"
        aria-labelledby="tour"
      >
        <p className="label">How it works</p>
        <h2 id="tour" className="display mt-3 text-4xl sm:text-5xl">
          Five steps, each one on the record.
        </h2>
        <ol ref={stepsRef} className="mt-10 border-t border-line">
          {steps.map((s, i) => (
            <li
              key={s.title}
              className="grid gap-3 border-b border-line py-7 sm:grid-cols-[5rem_14rem_1fr] sm:gap-6"
            >
              <span className="fig text-sm text-muted">
                {String(i + 1).padStart(2, '0')}
              </span>
              <h3 className="display text-3xl">{s.title}</h3>
              <div>
                <p className="max-w-xl text-muted">{s.body}</p>
                {s.link && <p className="mt-3 text-sm">{s.link}</p>}
                {s.title === 'Bankruptcy' && closed && (
                  <DocketReveal caseId={closed.id} />
                )}
              </div>
            </li>
          ))}
        </ol>
      </section>
    </>
  )
}

function Hero() {
  const root = useRef<HTMLElement>(null)
  const h1 = useRef<HTMLHeadingElement>(null)
  const underline = useRef<SVGPathElement>(null)

  useEffect(() => {
    if (prefersReducedMotion() || !h1.current) return
    const el = root.current
    let split: SplitText | undefined
    let cancelled = false
    const ctx = gsap.context(() => {
      gsap.set(underline.current, { drawSVG: '0%' })
      gsap.set('[data-hero-fade]', { autoAlpha: 0, y: 12 })
    }, el ?? undefined)

    void whenIntroDone().then(() => {
      if (cancelled || !h1.current) return
      split = SplitText.create(h1.current, {
        type: 'lines',
        mask: 'lines',
        autoSplit: true,
        // SplitText masks clone the heading, so the underline is drawn on the live copies.
        onSplit: (self) =>
          gsap
            .timeline({ delay: HERO_HOLD })
            .from(self.lines, {
              yPercent: 110,
              duration: 1.1,
              ease: 'expo.out',
              stagger: 0.06,
            })
            .fromTo(
              h1.current?.querySelectorAll('svg path') ?? [],
              { drawSVG: '0%' },
              { drawSVG: '100%', duration: 0.9, ease: 'power2.inOut' },
              0.8,
            ),
      })
      gsap.to('[data-hero-fade]', {
        autoAlpha: 1,
        y: 0,
        duration: 0.8,
        ease: 'power2.out',
        stagger: 0.1,
        delay: HERO_HOLD + 0.35,
      })
    })

    return () => {
      cancelled = true
      split?.revert()
      ctx.revert()
    }
  }, [])

  return (
    <section
      ref={root}
      className="relative overflow-hidden border-b border-line"
    >
      <HeroDots />
      <div className="relative grid gap-12 px-5 py-14 sm:px-8 lg:grid-cols-[1.25fr_1fr] lg:items-start lg:gap-14 lg:px-12 lg:py-20">
        <div>
          <p data-hero-fade className="label">
            An accounting firm for AI agents
          </p>
          <h1 ref={h1} className="display mt-5 text-[clamp(3rem,8.4vw,6.5rem)]">
            Books you can{' '}
            <span className="relative inline-block">
              <em>check</em>
              <svg
                aria-hidden
                viewBox="0 0 200 14"
                preserveAspectRatio="none"
                className="pointer-events-none absolute bottom-[0.02em] left-0 h-[0.16em] w-[calc(100%-0.3em)] overflow-visible"
              >
                <path
                  ref={underline}
                  d="M3 9 C 45 2, 92 13, 134 6 S 188 4, 197 8"
                  fill="none"
                  stroke="var(--color-fg)"
                  strokeWidth="2.5"
                  strokeLinecap="round"
                />
              </svg>
              ,
            </span>{' '}
            not just trust.
          </h1>
          <p
            data-hero-fade
            className="mt-8 max-w-lg text-base text-muted sm:text-lg"
          >
            Fiduciary audits AI agents against the public ledger, publishes an
            opinion, and winds a failed agent down fairly. Every figure links to
            its proof.
          </p>
          <div data-hero-fade className="mt-8 flex flex-wrap gap-3">
            <Button
              as={Link}
              to="/audit"
              color="primary"
              radius="full"
              className="font-medium"
            >
              Audit an agent
            </Button>
            <Button
              as={Link}
              to="/books"
              variant="bordered"
              radius="full"
              className="border-control text-fg"
            >
              Read our own books
            </Button>
          </div>
        </div>

        <div className="min-w-0 lg:pt-8">
          <LiveConsole />
          <p className="mt-5 text-sm">
            <Link to="/books" hash="self-audit" className="step-link">
              Why we audited ourselves
            </Link>
          </p>
        </div>
      </div>
    </section>
  )
}

function Showcase({ books }: { books: UseQueryResult<Books> }) {
  const stage = useRef<HTMLElement>(null)
  const panel = useRef<HTMLDivElement>(null)
  const words = useRef<HTMLDivElement>(null)
  const n = books.data?.network

  useEffect(() => {
    const el = stage.current
    if (!el || !panel.current || !words.current) return
    const mm = gsap.matchMedia()
    mm.add(
      '(min-width: 768px) and (prefers-reduced-motion: no-preference)',
      () => {
        const tl = gsap
          .timeline({
            scrollTrigger: {
              trigger: el,
              start: 'top top',
              end: '+=230%',
              pin: true,
              scrub: 0.6,
              anticipatePin: 1,
            },
          })
          .fromTo(
            panel.current,
            { clipPath: 'inset(24% 33% round 24px)' },
            {
              clipPath: 'inset(0% 0% round 0px)',
              ease: 'power2.inOut',
              duration: 1,
            },
          )
          .to({}, { duration: 0.7 })
          .to(panel.current, {
            clipPath: 'inset(0% 31% round 24px)',
            ease: 'power2.inOut',
            duration: 1,
          })
          .fromTo(
            words.current?.children ?? [],
            { autoAlpha: 0, x: (i: number) => (i === 0 ? -60 : 60) },
            { autoAlpha: 1, x: 0, duration: 0.6, ease: 'power2.out' },
            '<0.4',
          )
        return () => {
          tl.scrollTrigger?.kill()
          tl.kill()
        }
      },
    )
    return () => mm.revert()
  }, [])

  const counters = n ? counterValues(n) : []

  return (
    <section
      ref={stage}
      aria-label="Live counters"
      className="relative overflow-hidden border-b border-line md:h-dvh"
    >
      <div
        ref={words}
        aria-hidden
        className="pointer-events-none absolute inset-x-0 top-1/2 hidden -translate-y-1/2 justify-between px-8 text-[clamp(3rem,9vw,8rem)] md:flex"
      >
        <span className="outline-word">On the</span>
        <span className="outline-word">record</span>
      </div>
      <div
        ref={panel}
        className="relative m-5 rounded-[32px] bg-fg p-8 text-ink sm:m-8 md:absolute md:inset-0 md:m-0 md:grid md:place-items-center md:rounded-none md:[clip-path:inset(0_31%_round_24px)]"
      >
        <div className="w-full max-w-md md:max-w-sm">
          <h2 className="display text-4xl sm:text-5xl">
            Every figure links to its proof.
          </h2>
          <dl className="mt-8 grid grid-cols-2 gap-4">
            {counters.map(([label, v]) => (
              <div
                key={label}
                className="rounded-[20px] border border-ink/20 p-4"
              >
                <dt className="label text-ink/75">{label}</dt>
                <dd className="mt-3 flex h-[1.05em] items-center text-4xl leading-none">
                  {v === null || v === undefined ? (
                    <span className="dot">n/a</span>
                  ) : (
                    <RollingNumber value={v} />
                  )}
                </dd>
              </div>
            ))}
          </dl>
          <p className="label mt-5 min-h-8 text-ink/75">
            {n?.impactAsOf
              ? `Network figures as of ${formatDateTime(n.impactAsOf)}`
              : '\u00a0'}
          </p>
        </div>
      </div>
    </section>
  )
}

/** Opens the docket from the seal with a circular clip-path reveal. */
function DocketReveal({ caseId }: { caseId: string }) {
  const box = useRef<HTMLDivElement>(null)
  const q = useQuery(caseQuery(caseId))
  const events = q.data
    ? [...q.data.events]
        .sort((a, b) => (a.hcsSeq ?? 0) - (b.hcsSeq ?? 0))
        .slice(0, 5)
    : []
  const topic = q.data?.docketTopicId

  useEffect(() => {
    const el = box.current
    if (!el || !events.length || prefersReducedMotion()) return
    const closed = 'circle(0px at 32px 32px)'
    gsap.set(el, { clipPath: closed })
    const trigger = ScrollTrigger.create({
      trigger: el,
      start: 'top 75%',
      once: true,
      onEnter: () => {
        gsap.to(el, {
          clipPath: 'circle(160% at 32px 32px)',
          duration: 1.2,
          ease: 'power3.inOut',
        })
      },
    })
    return () => {
      trigger.kill()
      gsap.set(el, { clearProps: 'clipPath' })
    }
  }, [events.length])

  if (!events.length) return null
  return (
    <div
      ref={box}
      className="mt-6 rounded-[32px] border border-line bg-raised p-5"
    >
      <div className="flex items-center gap-3">
        <Seal className="size-8 text-[2rem]" />
        <p className="label">From the docket</p>
      </div>
      <ol className="mt-4 space-y-2">
        {events.map((e) => (
          <li key={e.id} className="flex flex-wrap items-baseline gap-x-4">
            <span className="label text-fg">{e.type}</span>
            <time className="fig text-xs text-muted" dateTime={e.createdAt}>
              {formatDateTime(e.createdAt)}
            </time>
            {topic && e.hcsSeq && hashscan.message(topic, e.txId) && (
              <a
                href={hashscan.message(topic, e.txId) ?? undefined}
                target="_blank"
                rel="noopener noreferrer"
                className="fig text-xs text-muted underline decoration-control underline-offset-4 hover:text-fg"
              >
                message {e.hcsSeq}
              </a>
            )}
          </li>
        ))}
      </ol>
    </div>
  )
}
