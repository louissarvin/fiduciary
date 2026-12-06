import { describe, expect, it } from 'vitest'
import { prepare, signingSummary } from './flow'

// Needs the backend on VITE_API_URL (default :3700). Skipped when it is down.
const up = await fetch('http://localhost:3700/health/ready').then(
  (r) => r.ok,
  () => false,
)

describe.skipIf(!up)('prepare against the live backend', () => {
  const body = { accountId: '0.0.11724724' }
  it('pins the catalog payee and picks a safe offer for each route', async () => {
    // Claims are left out: the API refuses a closed case before it quotes a price.
    for (const [path, b] of [
      ['/audit', body],
      ['/premortem', body],
      ['/chapter/enroll', body],
    ] as const) {
      const q = await prepare(path, b, '0.0.1111')
      const s = signingSummary(q)
      expect(s.to).toBe(q.lock.payTo)
      expect(q.offer.extra?.feePayer).not.toBe('0.0.1111')
      expect(BigInt(s.amount)).toBeGreaterThan(0n)
    }
  })
})
