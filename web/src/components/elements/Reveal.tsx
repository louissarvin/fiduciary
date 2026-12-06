import { useReveal } from '@/hooks/useReveal'

/** Wraps a block so its direct children fade up in sequence on scroll. */
export default function Reveal({
  children,
  className,
}: {
  children: React.ReactNode
  className?: string
}) {
  const ref = useReveal<HTMLDivElement>(0.08)
  return (
    <div ref={ref} className={className}>
      {children}
    </div>
  )
}
