import { Button } from '@heroui/button'
import { Skeleton } from '@heroui/skeleton'

export function Loading({
  rows = 3,
  label = 'Loading',
}: {
  rows?: number
  label?: string
}) {
  return (
    <div role="status" aria-live="polite" className="space-y-3">
      <span className="sr-only">{label}</span>
      {Array.from({ length: rows }, (_, i) => (
        <Skeleton
          key={i}
          className="h-5 rounded-lg bg-fg/5"
          style={{ width: `${92 - i * 14}%` }}
        />
      ))}
    </div>
  )
}

interface ErrorStateProps {
  title?: string
  message: string
  onRetry?: () => void
}

export function ErrorState({
  title = 'Could not load this',
  message,
  onRetry,
}: ErrorStateProps) {
  return (
    <div
      role="alert"
      className="rounded-[20px] border border-line-strong bg-fg/[0.03] p-5"
    >
      <p className="text-sm font-medium text-fg">{title}</p>
      <p className="mt-1 text-sm text-muted">{message}</p>
      {onRetry && (
        <Button
          size="sm"
          variant="bordered"
          className="mt-4 border-control text-fg"
          onPress={onRetry}
        >
          Try again
        </Button>
      )}
    </div>
  )
}

export const errorMessage = (e: unknown) =>
  e instanceof Error ? e.message : 'Something went wrong.'
