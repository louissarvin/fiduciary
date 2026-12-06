import { Link } from '@tanstack/react-router'
import { useEffect, useRef, useState } from 'react'
import Logo from '@/components/elements/Logo'
import { cnm } from '@/utils/style'

const NAV = [
  { to: '/audit', label: 'Audit' },
  { to: '/premortem', label: 'Premortem' },
  { to: '/enroll', label: 'Enroll' },
  { to: '/cases', label: 'Cases' },
  { to: '/books', label: 'Books' },
] as const

const pill =
  'label rounded-full px-3.5 py-2 transition-colors hover:bg-fg/5 hover:text-fg data-[status=active]:bg-fg/10 data-[status=active]:text-fg'

/** Floating pill nav. Under md the links collapse into a disclosure menu. */
export default function SiteNav() {
  const [open, setOpen] = useState(false)
  const toggle = useRef<HTMLButtonElement>(null)

  useEffect(() => {
    if (!open) return
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return
      setOpen(false)
      toggle.current?.focus()
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [open])

  return (
    <header className="pointer-events-none sticky top-0 z-40 px-3 pt-3 sm:px-5">
      <div className="pointer-events-auto relative mx-auto max-w-4xl">
        <div className="flex items-center justify-between gap-2 rounded-full border border-line bg-ink/70 py-2 pl-3 pr-2 backdrop-blur-md">
          <Link
            to="/"
            onClick={() => setOpen(false)}
            className="flex items-center gap-2 rounded-full pr-2 text-fg"
          >
            <Logo navTarget className="size-9" />
            <span className="display text-[24px] leading-none">Fiduciary</span>
          </Link>

          <nav aria-label="Primary" className="hidden items-center gap-0.5 md:flex">
            {NAV.map((n) => (
              <Link key={n.to} to={n.to} className={cnm(pill, 'text-muted')}>
                {n.label}
              </Link>
            ))}
          </nav>

          <div className="flex items-center gap-2">
            <Link
              to="/audit"
              className="hidden rounded-full bg-fg px-4 py-2 text-sm font-medium text-ink transition-colors hover:bg-fg/85 md:inline-block"
            >
              Order an audit
            </Link>
            <button
              ref={toggle}
              type="button"
              aria-expanded={open}
              aria-controls="mobile-nav"
              onClick={() => setOpen((v) => !v)}
              className="label rounded-full border border-line-strong px-4 py-2 text-fg md:hidden"
            >
              {open ? 'Close' : 'Menu'}
            </button>
          </div>
        </div>

        {open && (
          <nav
            id="mobile-nav"
            aria-label="Primary"
            className="absolute inset-x-0 top-full mt-2 rounded-3xl border border-line bg-raised p-2 md:hidden"
          >
            <ul>
              {NAV.map((n) => (
                <li key={n.to}>
                  <Link
                    to={n.to}
                    onClick={() => setOpen(false)}
                    className={cnm(pill, 'block py-3 text-muted')}
                  >
                    {n.label}
                  </Link>
                </li>
              ))}
            </ul>
            <Link
              to="/audit"
              onClick={() => setOpen(false)}
              className="mt-2 block rounded-full bg-fg px-4 py-3 text-center text-sm font-medium text-ink"
            >
              Order an audit
            </Link>
          </nav>
        )}
      </div>
    </header>
  )
}
