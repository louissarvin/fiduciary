import { Link, useRouter } from '@tanstack/react-router'
import { Button } from '@heroui/button'

interface ErrorPageProps {
  error?: unknown
  reset?: () => void
}

export default function ErrorPage({ reset }: ErrorPageProps) {
  const router = useRouter()
  return (
    <div className="mx-auto flex min-h-dvh max-w-xl flex-col justify-center px-6 py-20">
      <p className="label">Error</p>
      <h1 className="display mt-3 text-5xl">
        Something went wrong on our side.
      </h1>
      <p className="mt-4 text-muted">
        The page failed to render. Your data is untouched. Try again, or head
        back to the start.
      </p>
      <div className="mt-8 flex gap-3">
        <Button
          color="primary"
          onPress={() => (reset ? reset() : router.invalidate())}
        >
          Try again
        </Button>
        <Button
          as={Link}
          to="/"
          variant="bordered"
          className="border-control text-fg"
        >
          Home
        </Button>
      </div>
    </div>
  )
}
