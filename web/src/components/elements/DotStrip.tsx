import { cnm } from '@/utils/style'

interface DotStripProps {
  count: number
  /** What one dot stands for, e.g. "payer". Read out once instead of every dot. */
  unit: string
  /** Paints the last dot in the stamp color (the latest item). */
  stampLast?: boolean
  className?: string
}

const MAX = 28

/** One paper dot per item. Decorative; the count is announced as text. */
export default function DotStrip({
  count,
  unit,
  stampLast,
  className,
}: DotStripProps) {
  const shown = Math.min(count, MAX)
  return (
    <span className={cnm('inline-flex items-center gap-1.5', className)}>
      <span className="sr-only">
        {count} {unit}
        {count === 1 ? '' : 's'}
      </span>
      <span aria-hidden className="flex flex-wrap items-center gap-1.5">
        {Array.from({ length: shown }, (_, i) => (
          <i
            key={i}
            data-dot
            className={cnm(
              'block size-2 rounded-full',
              stampLast && i === shown - 1 ? 'bg-stamp' : 'bg-fg/80',
            )}
          />
        ))}
        {count > MAX && (
          <span className="fig ml-1 text-[10px] text-muted">
            +{count - MAX}
          </span>
        )}
      </span>
    </span>
  )
}
