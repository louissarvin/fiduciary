import { createServerFn } from '@tanstack/react-start'
import { getRequest } from '@tanstack/react-start/server'

/** True when this browser session already saw the logo intro (session cookie set by the client). */
export const readIntroSeen = createServerFn({ method: 'GET' }).handler(() => {
  const cookies = getRequest().headers.get('cookie') ?? ''
  return cookies.split(';').some((c) => c.trim() === 'fiduciary-intro=1')
})
