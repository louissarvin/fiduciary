import { cnm } from '@/utils/style'

interface SealProps {
  className?: string
  navTarget?: boolean
}

/** Fiduciary's mark: a vermilion circle with a serif F. Size comes from className (font-size scales the F). */
export default function Seal({ className, navTarget }: SealProps) {
  return (
    <span
      aria-hidden
      data-nav-seal={navTarget ? '' : undefined}
      className={cnm(
        'relative grid shrink-0 place-items-center rounded-full bg-stamp text-ink',
        className,
      )}
    >
      <span className="absolute inset-[9%] rounded-full border border-ink/70" />
      <span className="display relative italic leading-none [font-size:0.62em]">
        F
      </span>
    </span>
  )
}
