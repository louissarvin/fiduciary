import {
  HeadContent,
  Link,
  Scripts,
  createRootRouteWithContext,
} from '@tanstack/react-router'
import { TanStackRouterDevtoolsPanel } from '@tanstack/react-router-devtools'
import { TanStackDevtools } from '@tanstack/react-devtools'

import geistFont from '@fontsource-variable/geist/files/geist-latin-wght-normal.woff2?url'
import serifFont from '@fontsource/instrument-serif/files/instrument-serif-latin-400-normal.woff2?url'
import serifItalicFont from '@fontsource/instrument-serif/files/instrument-serif-latin-400-italic.woff2?url'
import HeroUIProvider from '../providers/HeroUIProvider'
import LenisSmoothScrollProvider from '../providers/LenisSmoothScrollProvider'
import ErrorPage from '../components/ErrorPage'
import Shell from '../components/Shell'
import { config } from '../config'

import TanStackQueryDevtools from '../integrations/tanstack-query/devtools'

import { readIntroSeen } from '../utils/intro.functions'
import appCss from '../styles.css?url'

import type { QueryClient } from '@tanstack/react-query'

interface MyRouterContext {
  queryClient: QueryClient
}

export const Route = createRootRouteWithContext<MyRouterContext>()({
  loader: async () => ({ introSeen: await readIntroSeen() }),
  errorComponent: ({ error, reset }) => (
    <ErrorPage error={error} reset={reset} />
  ),
  head: () => ({
    meta: [
      { charSet: 'utf-8' },
      { name: 'theme-color', content: '#120F0C' },
      {
        name: 'viewport',
        content: 'width=device-width, initial-scale=1',
      },
      {
        title:
          'Fiduciary: independent audits and fair wind-downs for AI agents',
      },
      {
        name: 'description',
        content: config.appDescription,
      },
      { property: 'og:image', content: '/assets/og.png' },
      { name: 'twitter:card', content: 'summary_large_image' },
    ],
    links: [
      ...[serifFont, serifItalicFont, geistFont].map((href) => ({
        rel: 'preload',
        as: 'font',
        type: 'font/woff2',
        crossOrigin: 'anonymous' as const,
        href,
      })),
      { rel: 'icon', href: '/favicon.ico', sizes: '32x32' },
      { rel: 'icon', type: 'image/png', href: '/assets/logo-256.png' },
      { rel: 'apple-touch-icon', href: '/assets/apple-touch-icon.png' },
      { rel: 'manifest', href: '/manifest.json' },
      {
        rel: 'stylesheet',
        href: appCss,
      },
    ],
  }),

  notFoundComponent: NotFound,
  shellComponent: RootDocument,
})

function NotFound() {
  return (
    <div className="px-5 py-24 sm:px-8">
      <p className="label">404</p>
      <h1 className="display mt-3 text-5xl">Nothing filed here.</h1>
      <Link
        to="/"
        className="mt-6 inline-block text-fg underline underline-offset-4"
      >
        Back to the start
      </Link>
    </div>
  )
}

function RootDocument({ children }: { children: React.ReactNode }) {
  return (
    <html lang="en" className="dark" suppressHydrationWarning>
      <head>
        <HeadContent />
      </head>
      <body className="bg-ink text-fg antialiased">
        <HeroUIProvider>
          <LenisSmoothScrollProvider />
          <Shell>{children}</Shell>
          {import.meta.env.DEV && (
            <TanStackDevtools
              config={{ position: 'bottom-right' }}
              plugins={[
                {
                  name: 'Tanstack Router',
                  render: <TanStackRouterDevtoolsPanel />,
                },
                TanStackQueryDevtools,
              ]}
            />
          )}
        </HeroUIProvider>
        <Scripts />
      </body>
    </html>
  )
}
