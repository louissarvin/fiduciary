import { useEffect, useRef } from 'react'
import { gsap } from 'gsap'
import type { Verdict as VerdictType } from '@/lib/api/schemas'
import { prefersReducedMotion } from '@/utils/motion'
import { cnm } from '@/utils/style'

const MEANING: Record<VerdictType, string> = {
  CLEAN: 'No material risk signals found',
  QUALIFIED: 'Some risk signals worth a look',
  ADVERSE: 'Strong risk signals in the books',
}

// Not color-coded: CLEAN is a solid seal, QUALIFIED an outlined seal, ADVERSE an outlined seal with a strike.
// On ink the seal uses the stamp color; on paper (the receipt) it uses the deep stamp for contrast.
const FORM = {
  ink: {
    CLEAN: 'border-stamp bg-stamp text-ink [--seal-bg:var(--color-stamp)]',
    QUALIFIED: 'border-stamp bg-ink text-stamp [--seal-bg:var(--color-ink)]',
    ADVERSE: 'border-stamp bg-ink text-stamp [--seal-bg:var(--color-ink)]',
  },
  paper: {
    CLEAN:
      'border-stamp-deep bg-stamp-deep text-fg [--seal-bg:var(--color-stamp-deep)]',
    QUALIFIED:
      'border-stamp-deep bg-transparent text-stamp-deep [--seal-bg:var(--color-fg)]',
    ADVERSE:
      'border-stamp-deep bg-transparent text-stamp-deep [--seal-bg:var(--color-fg)]',
  },
} as const

interface VerdictProps {
  verdict: VerdictType
  size?: 'md' | 'lg'
  stamp?: boolean
  onPaper?: boolean
  className?: string
}

/** Auditor's seal. With `stamp` it lands once on mount. */
export default function Verdict({
  verdict,
  size = 'md',
  stamp = false,
  onPaper = false,
  className,
}: VerdictProps) {
  const ref = useRef<HTMLSpanElement>(null)

  useEffect(() => {
    const el = ref.current
    if (!stamp || !el || prefersReducedMotion()) return
    const tween = gsap.fromTo(
      el,
      { scale: 1.08, rotate: -2, autoAlpha: 0 },
      { scale: 1, rotate: 0, autoAlpha: 1, duration: 0.22, ease: 'power2.out' },
    )
    return () => {
      tween.kill()
      gsap.set(el, { clearProps: 'all' })
    }
  }, [stamp, verdict])

  return (
    <span
      ref={ref}
      role="img"
      aria-label={`Opinion: ${verdict}. ${MEANING[verdict]}.`}
      className={cnm(
        'relative inline-flex select-none items-center overflow-hidden border-2 font-mono uppercase',
        size === 'lg'
          ? 'rounded-xl px-5 py-2 text-2xl tracking-[0.18em] sm:text-3xl'
          : 'rounded-full px-2.5 py-0.5 text-[11px] tracking-[0.14em]',
        FORM[onPaper ? 'paper' : 'ink'][verdict],
        className,
      )}
    >
      {verdict === 'ADVERSE' && (
        <svg
          aria-hidden
          className="absolute inset-0 size-full"
          preserveAspectRatio="none"
        >
          <line
            x1="0"
            y1="100%"
            x2="100%"
            y2="0"
            stroke="currentColor"
            strokeWidth="1.5"
            vectorEffect="non-scaling-stroke"
          />
        </svg>
      )}
      <span
        className={cnm(
          'relative',
          // Halo in the seal's own background knocks the letters out of the strike.
          verdict === 'ADVERSE' &&
            '[-webkit-text-stroke:4px_var(--seal-bg)] [paint-order:stroke_fill]',
        )}
      >
        {verdict}
      </span>
    </span>
  )
}

export const verdictMeaning = (v: VerdictType) => MEANING[v]
