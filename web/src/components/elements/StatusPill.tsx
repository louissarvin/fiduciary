import { humanize } from '@/utils/format'
import { cnm } from '@/utils/style'

export default function StatusPill({ status }: { status: string }) {
  const tone =
    status === 'CLOSED'
      ? 'text-muted border-line-strong'
      : 'text-fg border-control'
  return (
    <span
      className={cnm(
        'label inline-block rounded-full border px-2.5 py-0.5',
        tone,
      )}
    >
      {humanize(status)}
    </span>
  )
}
