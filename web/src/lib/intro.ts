const EVENT = 'fiduciary:intro-done'

let finished = typeof window === 'undefined'

/** Marks the logo intro as over (or skipped) so hero motion can start. */
export function markIntroDone() {
  finished = true
  window.dispatchEvent(new Event(EVENT))
}

/** Resolves once the intro has finished or was skipped. */
export function whenIntroDone(): Promise<void> {
  if (finished) return Promise.resolve()
  return new Promise((resolve) =>
    window.addEventListener(EVENT, () => resolve(), { once: true }),
  )
}

export const introSeen = () => finished
