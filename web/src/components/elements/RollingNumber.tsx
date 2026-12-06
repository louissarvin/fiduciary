import { useEffect, useLayoutEffect, useRef } from 'react'
import { gsap } from '@/lib/gsap'
import { prefersReducedMotion } from '@/utils/motion'
import { cnm } from '@/utils/style'

interface RollingNumberProps {
  value: number
  /** When set, the roll waits for this to turn true instead of observing visibility. */
  active?: boolean
  className?: string
}

const DIGITS = ['0', '1', '2', '3', '4', '5', '6', '7', '8', '9']
const ROW = 1.05
const isDigit = (c: string) => c >= '0' && c <= '9'
const useIsoLayoutEffect =
  typeof window === 'undefined' ? useEffect : useLayoutEffect

/**
 * Counter in Geist Mono whose digits roll up from zero through a dot-grid mask that resolves to
 * solid type. The server renders the final value; motion starts on the client when visible.
 * Screen readers get the final text only.
 */
export default function RollingNumber({
  value,
  active,
  className,
}: RollingNumberProps) {
  const root = useRef<HTMLSpanElement>(null)
  const played = useRef(false)
  const prev = useRef<Array<number>>([])
  const text = value.toLocaleString('en-US')
  const chars = [...text]

  const strips = () =>
    Array.from(
      root.current?.querySelectorAll<HTMLElement>('[data-strip]') ?? [],
    )
  const windows = () => strips().map((el) => el.parentElement as HTMLElement)
  const digitsOf = () => strips().map((el) => Number(el.dataset.strip))

  // Hide the final value before first paint on client navigations.
  useIsoLayoutEffect(() => {
    if (played.current || prefersReducedMotion()) return
    gsap.set(strips(), {
      yPercent: (_, el: HTMLElement) => Number(el.dataset.strip) * 10,
    })
    windows().forEach((w) => w.classList.add('dotted'))
    gsap.set(windows(), { '--dot': '46%' })
  }, [])

  const resolve = () => {
    gsap.to(windows(), {
      '--dot': '140%',
      duration: 0.5,
      ease: 'power1.in',
      onComplete: () => windows().forEach((w) => w.classList.remove('dotted')),
    })
  }

  useEffect(() => {
    const current = digitsOf()
    if (!played.current) return
    const before = prev.current
    prev.current = current
    if (before.length !== current.length || prefersReducedMotion()) return
    gsap.fromTo(
      strips(),
      { yPercent: (i: number) => (current[i] - before[i]) * 10 },
      { yPercent: 0, duration: 0.8, ease: 'power3.out', stagger: 0.04 },
    )
  }, [text])

  useEffect(() => {
    const el = root.current
    if (!el || played.current) return
    if (prefersReducedMotion()) {
      played.current = true
      prev.current = digitsOf()
      return
    }
    const play = () => {
      if (played.current) return
      played.current = true
      prev.current = digitsOf()
      gsap.to(strips(), {
        yPercent: 0,
        duration: 1.4,
        ease: 'power3.out',
        stagger: { each: 0.09, from: 'end' },
        onComplete: resolve,
      })
    }
    if (active === undefined) {
      const io = new IntersectionObserver(
        ([entry]) => {
          if (entry.isIntersecting) {
            io.disconnect()
            play()
          }
        },
        { threshold: 0.6 },
      )
      io.observe(el)
      return () => io.disconnect()
    }
    if (active) play()
  }, [active])

  return (
    <span
      ref={root}
      className={cnm('fig inline-flex font-medium leading-none', className)}
    >
      <span className="sr-only">{text}</span>
      <span aria-hidden className="inline-flex" aria-live="off">
        {chars.map((c, i) =>
          isDigit(c) ? (
            <span
              key={i}
              className="inline-block w-[0.62em] overflow-hidden"
              style={{ height: `${ROW}em` }}
            >
              <span
                data-strip={c}
                className="flex flex-col will-change-transform"
                style={{ marginTop: `${-Number(c) * ROW}em` }}
              >
                {DIGITS.map((d) => (
                  <span
                    key={d}
                    className="block text-center leading-[1.05]"
                    style={{ height: `${ROW}em` }}
                  >
                    {d}
                  </span>
                ))}
              </span>
            </span>
          ) : (
            <span key={i} className="inline-block w-[0.4em] text-center">
              {c}
            </span>
          ),
        )}
      </span>
    </span>
  )
}
