// @vitest-environment jsdom
import { cleanup, render } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import RollingNumber from './RollingNumber'
import type { Books } from '@/lib/api/schemas'
import { counterValues } from '@/utils/counters'

// gsap reads matchMedia at import time, so the stubs must exist before the imports run.
vi.hoisted(() => {
  Object.defineProperty(window, 'matchMedia', {
    value: (q: string) => ({
      matches: q.includes('reduce'),
      media: q,
      addEventListener() {},
      removeEventListener() {},
    }),
  })
  Object.defineProperty(window, 'IntersectionObserver', {
    value: class {
      observe() {}
      disconnect() {}
    },
  })
})

afterEach(cleanup)

const shown = (root: ParentNode) =>
  Array.from(root.querySelectorAll<HTMLElement>('[data-strip]'))
    .map((e) => e.dataset.strip)
    .join('')

describe('RollingNumber', () => {
  it.each([0, 3, 10, 15, 23, 168, 1234])(
    'renders the final value %i in the markup and for screen readers',
    (v) => {
      const { container } = render(<RollingNumber value={v} />)
      expect(shown(container)).toBe(String(v))
      expect(container.querySelector('.sr-only')?.textContent).toBe(
        v.toLocaleString('en-US'),
      )
      expect(
        container.querySelector('[aria-live]')?.getAttribute('aria-live'),
      ).toBe('off')
    },
  )

  it('offsets every strip so the settled digit is the one shown', () => {
    const { container } = render(<RollingNumber value={15} />)
    const margins = Array.from(
      container.querySelectorAll<HTMLElement>('[data-strip]'),
    ).map((e) => e.style.marginTop)
    expect(margins).toEqual(['-1.05em', '-5.25em'])
  })
})

describe('counterValues', () => {
  it('maps /books network figures to the counters without altering them', () => {
    const network = {
      auditsPublished: 15,
      cases: 3,
      accountsTouched: 23,
      hcsMessagesPublished: 168,
    } as Books['network']
    expect(counterValues(network)).toEqual([
      ['Audits published', 15],
      ['Cases on the docket', 3],
      ['Accounts touched', 23],
      ['HCS messages', 168],
    ])
  })
})
