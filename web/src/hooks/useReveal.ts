import { useEffect, useLayoutEffect, useRef } from 'react'
import { ScrollTrigger, gsap } from '@/lib/gsap'
import { prefersReducedMotion } from '@/utils/motion'

const useIsoLayoutEffect =
  typeof window === 'undefined' ? useEffect : useLayoutEffect

/**
 * Fades the children of the ref'd element up 12px as they scroll into view, once.
 * The server renders them in place; reduced motion leaves them untouched.
 */
export function useReveal<T extends HTMLElement>(
  stagger = 0.06,
  key?: unknown,
) {
  const ref = useRef<T>(null)

  useIsoLayoutEffect(() => {
    const kids = Array.from(ref.current?.children ?? [])
    if (!kids.length || prefersReducedMotion()) return
    gsap.set(kids, { autoAlpha: 0, y: 12 })
    return () => {
      gsap.set(kids, { clearProps: 'opacity,visibility,transform' })
    }
  }, [key])

  useEffect(() => {
    const kids = Array.from(ref.current?.children ?? [])
    if (!kids.length || prefersReducedMotion()) return
    const batches = ScrollTrigger.batch(kids, {
      start: 'top 92%',
      once: true,
      onEnter: (els) =>
        gsap.to(els, {
          autoAlpha: 1,
          y: 0,
          duration: 0.6,
          ease: 'power2.out',
          stagger,
          overwrite: true,
          clearProps: 'transform',
        }),
    })
    return () => batches.forEach((t) => t.kill())
  }, [key, stagger])

  return ref
}
