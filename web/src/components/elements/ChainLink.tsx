import { ArrowUpRight } from 'lucide-react'
import { cnm } from '@/utils/style'

interface ChainLinkProps {
  href: string | null | undefined
  children: React.ReactNode
  className?: string
}

/** External proof link. Renders plain text when the URL was rejected upstream. */
export default function ChainLink({
  href,
  children,
  className,
}: ChainLinkProps) {
  if (!href) return <span className={cnm('fig', className)}>{children}</span>
  return (
    <a
      href={href}
      target="_blank"
      rel="noopener noreferrer"
      className={cnm(
        'fig relative inline-flex items-center gap-1 text-fg/90 underline decoration-control decoration-1 underline-offset-4 hover:decoration-2 transition-colors hover:text-fg hover:decoration-fg hover:decoration-2',
        className,
      )}
    >
      {children}
      <ArrowUpRight aria-hidden size={12} className="shrink-0 text-muted" />
      <span className="sr-only"> (opens in a new tab)</span>
    </a>
  )
}
