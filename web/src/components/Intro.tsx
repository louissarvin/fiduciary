import { useEffect, useRef, useState } from 'react'
import Logo from '@/components/elements/Logo'
import { Flip, gsap } from '@/lib/gsap'
import { markIntroDone } from '@/lib/intro'
import { prefersReducedMotion } from '@/utils/motion'

const WORD = [...'FIDUCIARY']
const KEY = 'fiduciary-intro'

/**
 * Logo intro, once per session, skippable. Dot-matrix FIDUCIARY lights up, the seal stamps on,
 * the letters collapse into it and the seal flies to the nav (Flip). Server markup already
 * covers the page; a CSS fallback releases it if scripts never run.
 */
export default function Intro({ seen: seenOnServer }: { seen: boolean }) {
  const layer = useRef<HTMLDivElement>(null)
  const bg = useRef<HTMLDivElement>(null)
  const word = useRef<HTMLDivElement>(null)
  const seal = useRef<HTMLDivElement>(null)
  const [done, setDone] = useState(seenOnServer)

  useEffect(() => {
    if (seenOnServer || prefersReducedMotion()) {
      setDone(true)
      markIntroDone()
      return
    }
    // Session cookie, so the server can leave the overlay out on later loads.
    document.cookie = `${KEY}=1; path=/; SameSite=Lax`

    const navSeal = document.querySelector<HTMLElement>('[data-nav-seal]')
    const letters = Array.from(word.current?.children ?? [])
    if (!layer.current || !bg.current || !seal.current || !navSeal) {
      setDone(true)
      markIntroDone()
      return
    }
    gsap.set(navSeal, { autoAlpha: 0 })
    gsap.set(letters, { autoAlpha: 0 })
    gsap.set(seal.current, { scale: 2.4, autoAlpha: 0 })

    let finished = false
    const finish = () => {
      if (finished) return
      finished = true
      tl.kill()
      gsap.set(navSeal, { autoAlpha: 1 })
      setDone(true)
      markIntroDone()
    }

    const center = () => {
      const r = seal.current?.getBoundingClientRect()
      return r ? r.left + r.width / 2 : 0
    }

    const tl = gsap
      .timeline({ onComplete: finish })
      .to(letters, {
        autoAlpha: 1,
        duration: 0.08,
        stagger: { each: 0.06, from: 'random' },
      })
      .to(
        seal.current,
        { scale: 1, autoAlpha: 1, duration: 0.22, ease: 'power3.in' },
        '+=0.1',
      )
      .to(seal.current, {
        x: 3,
        duration: 0.03,
        repeat: 5,
        yoyo: true,
        ease: 'none',
      })
      .set(seal.current, { x: 0 })
      .to(letters, {
        x: (_, el: HTMLElement) =>
          center() -
          (el.getBoundingClientRect().left +
            el.getBoundingClientRect().width / 2),
        scale: 0.2,
        autoAlpha: 0,
        duration: 0.35,
        ease: 'power3.in',
        stagger: 0.02,
      })
      .add(() => {
        if (seal.current)
          Flip.fit(seal.current, navSeal, {
            scale: true,
            duration: 0.6,
            ease: 'expo.inOut',
          })
      })
      .to(
        bg.current,
        { autoAlpha: 0, duration: 0.45, ease: 'power2.out' },
        '<0.1',
      )
      .to({}, { duration: 0.2 })

    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') finish()
    }
    window.addEventListener('keydown', onKey)
    return () => {
      window.removeEventListener('keydown', onKey)
      if (!finished) {
        tl.kill()
        gsap.set(navSeal, { autoAlpha: 1 })
        markIntroDone()
      }
    }
  }, [])

  if (done) return null

  return (
    <div
      ref={layer}
      className="intro-layer fixed inset-0 z-[100]"
      role="presentation"
    >
      <div ref={bg} className="absolute inset-0 bg-ink" />
      <div className="absolute inset-0 grid place-items-center">
        <div className="relative">
          <div
            ref={word}
            aria-hidden
            className="dot flex text-[clamp(2rem,10vw,6.5rem)] leading-none text-fg"
          >
            {WORD.map((c, i) => (
              <span key={i}>{c}</span>
            ))}
          </div>
          <div
            ref={seal}
            className="absolute left-1/2 top-1/2 -translate-x-1/2 -translate-y-1/2"
          >
            <Logo px={256} className="size-[clamp(4rem,14vw,7rem)]" />
          </div>
        </div>
      </div>
      <button
        type="button"
        onClick={() => {
          window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }))
        }}
        className="label absolute bottom-6 right-6 rounded-full border border-control px-4 py-2 text-muted transition-colors hover:text-fg"
      >
        Skip intro
      </button>
    </div>
  )
}
