import { describe, expect, it } from 'vitest'
import {
  
  allDone,
  consentBody,
  isEnrollConsent,
  planEnroll
} from './plan'
import type {EnrollFacts} from './plan';

const T = '0xtrustee'
const base: EnrollFacts = {
  account: '0.0.1111',
  agentId: '245',
  hbarWanted: 100n,
  usdcWanted: 0n,
  hbarGranted: 0n,
  usdcGranted: 0n,
  trusteeEvm: T,
  accountEvm: '0xowner',
  ownerEvm: '0xowner',
  approvedEvm: '0x0000000000000000000000000000000000000000',
  agentWalletEvm: null,
  consentPosted: false,
  enrollmentStatus: null,
}
const states = (f: EnrollFacts) =>
  planEnroll(f).map((s) => `${s.id}:${s.state}`)

describe('planEnroll', () => {
  it('starts at the allowance and keeps later steps waiting', () => {
    expect(states(base)).toEqual([
      'ALLOWANCE:current',
      'IDENTITY_APPROVE:todo',
      'CONSENT:todo',
      'PAY:todo',
    ])
  })
  it('advances one verified step at a time', () => {
    const a = { ...base, hbarGranted: 100n }
    expect(states(a)[1]).toBe('IDENTITY_APPROVE:current')
    const b = { ...a, approvedEvm: T }
    expect(states(b)).toEqual([
      'ALLOWANCE:done',
      'IDENTITY_APPROVE:done',
      'CONSENT:current',
      'PAY:todo',
    ])
    const c = { ...b, consentPosted: true }
    expect(states(c)[3]).toBe('PAY:current')
    expect(allDone(planEnroll({ ...c, enrollmentStatus: 'ACTIVE' }))).toBe(true)
  })
  it('requires a USDC allowance only when asked for', () => {
    expect(states({ ...base, hbarGranted: 100n, usdcWanted: 5n })[0]).toBe(
      'ALLOWANCE:current',
    )
    expect(
      states({
        ...base,
        hbarGranted: 100n,
        usdcWanted: 5n,
        usdcGranted: 5n,
      })[0],
    ).toBe('ALLOWANCE:done')
  })
  it('skips consent when the agent wallet already binds the account', () => {
    const f = {
      ...base,
      hbarGranted: 100n,
      approvedEvm: T,
      agentWalletEvm: '0xowner',
    }
    expect(states(f)[2]).toBe('CONSENT:skipped')
    expect(states(f)[3]).toBe('PAY:current')
  })
  it('blocks owner-only steps for a wallet that does not hold the identity', () => {
    const f = { ...base, hbarGranted: 100n, ownerEvm: '0xsomeoneelse' }
    const s = planEnroll(f)
    expect(s[1].state).toBe('blocked')
    expect(s[2].state).toBe('blocked')
    expect(s.some((x) => x.state === 'current')).toBe(false)
    expect(s[1].reason).toMatch(/0xsomeoneelse/)
  })
  it('treats an unapproved zero address as not approved even if trustee is zero-like', () => {
    expect(
      states({
        ...base,
        trusteeEvm: '0x0000000000000000000000000000000000000000',
        hbarGranted: 100n,
      })[1],
    ).toBe('IDENTITY_APPROVE:current')
  })
})

describe('consent', () => {
  it('builds the exact message', () => {
    expect(consentBody('0.0.1111', '245')).toEqual({
      t: 'CONSENT',
      decision: 'ENROLL',
      agent: '0.0.1111',
      agentId: '245',
      approve: true,
    })
    expect(() => consentBody('0.0.1111', '../x')).toThrow()
  })
  it('matches only the owner, the exact agent and approve true', () => {
    const m = consentBody('0.0.1111', '245')
    expect(isEnrollConsent({ ...m }, '0.0.9', '0.0.9', '0.0.1111', '245')).toBe(
      true,
    )
    expect(isEnrollConsent({ ...m }, '0.0.8', '0.0.9', '0.0.1111', '245')).toBe(
      false,
    )
    expect(
      isEnrollConsent(
        { ...m, approve: false },
        '0.0.9',
        '0.0.9',
        '0.0.1111',
        '245',
      ),
    ).toBe(false)
    expect(
      isEnrollConsent(
        { ...m, agentId: '246' },
        '0.0.9',
        '0.0.9',
        '0.0.1111',
        '245',
      ),
    ).toBe(false)
    expect(isEnrollConsent(null, '0.0.9', '0.0.9', '0.0.1111', '245')).toBe(
      false,
    )
  })
})
