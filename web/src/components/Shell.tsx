import { getRouteApi } from '@tanstack/react-router'
import Intro from '@/components/Intro'
import SiteFooter from '@/components/SiteFooter'
import SiteNav from '@/components/SiteNav'

const root = getRouteApi('__root__')

export default function Shell({ children }: { children: React.ReactNode }) {
  const { introSeen } = root.useLoaderData()
  return (
    <>
      <Intro seen={introSeen} />
      <div className="mx-auto flex min-h-dvh max-w-6xl flex-col border-x border-line">
        <a
          href="#main"
          className="sr-only focus:not-sr-only focus:absolute focus:left-4 focus:top-4 focus:z-50 focus:rounded-full focus:bg-stamp focus:px-4 focus:py-2 focus:text-ink"
        >
          Skip to content
        </a>
        <SiteNav />
        <main id="main" className="flex-1">
          {children}
        </main>
        <SiteFooter />
      </div>
    </>
  )
}
