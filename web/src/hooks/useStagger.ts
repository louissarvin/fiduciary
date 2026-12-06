import { useEffect, useRef } from 'react'
import { gsap } from 'gsap'
import { prefersReducedMotion } from '@/utils/motion'

/** Staggers in children of the ref'd element that have not been seen before (40 ms apart). */
export function useStagger<T extends HTMLElement>(count: number) {
  const ref = useRef<T>(null)
  useEffect(() => {
    const root = ref.current
    if (!root) return
    const fresh = Array.from(root.children).filter(
      (el): el is HTMLElement => el instanceof HTMLElement && !el.dataset.seen,
    )
    fresh.forEach((el) => (el.dataset.seen = '1'))
    if (!fresh.length || prefersReducedMotion()) return
    const tween = gsap.fromTo(
      fresh,
      { autoAlpha: 0, y: 8 },
      {
        autoAlpha: 1,
        y: 0,
        duration: 0.35,
        ease: 'power2.out',
        stagger: 0.04,
        clearProps: 'transform,opacity,visibility',
      },
    )
    return () => {
      tween.kill()
      gsap.set(fresh, { clearProps: 'all' })
    }
  }, [count])
  return ref
}
