import { AGENT_ID } from '@/lib/evm/erc8004'

export type StepId = 'ALLOWANCE' | 'IDENTITY_APPROVE' | 'CONSENT' | 'PAY'
export type StepState = 'done' | 'current' | 'todo' | 'blocked' | 'skipped'

export type EnrollFacts = {
  /** Connected HashPack account, which is also the agent account and the x402 payer. */
  account: string
  agentId: string
  hbarWanted: bigint
  usdcWanted: bigint
  hbarGranted: bigint
  usdcGranted: bigint
  /** Lowercase EVM addresses. */
  trusteeEvm: string
  accountEvm: string | null
  ownerEvm: string
  approvedEvm: string
  agentWalletEvm: string | null
  consentPosted: boolean
  enrollmentStatus: string | null
}

export type Step = { id: StepId; state: StepState; reason?: string }

const LIVE = new Set(['ACTIVE', 'NOTICE', 'IN_CASE'])
const ZERO = '0x0000000000000000000000000000000000000000'

/** Owner approval and consent are possible from this wallet only when it holds the NFT. */
const holdsIdentity = (f: EnrollFacts) =>
  f.accountEvm !== null && f.accountEvm === f.ownerEvm

/**
 * Orders the four steps and marks each from verified chain state. Only the first unfinished,
 * unblocked step is `current`, so a later step can never run before an earlier one is verified.
 */
export function planEnroll(f: EnrollFacts): Array<Step> {
  const allowanceOk =
    f.hbarGranted >= f.hbarWanted && f.usdcGranted >= f.usdcWanted
  const approved = f.approvedEvm !== ZERO && f.approvedEvm === f.trusteeEvm
  const walletBound =
    f.agentWalletEvm !== null &&
    f.agentWalletEvm !== ZERO &&
    f.agentWalletEvm === f.accountEvm
  const enrolled = f.enrollmentStatus !== null && LIVE.has(f.enrollmentStatus)

  const steps: Array<Step> = [
    { id: 'ALLOWANCE', state: allowanceOk ? 'done' : 'todo' },
    approved
      ? { id: 'IDENTITY_APPROVE', state: 'done' }
      : holdsIdentity(f)
        ? { id: 'IDENTITY_APPROVE', state: 'todo' }
        : {
            id: 'IDENTITY_APPROVE',
            state: 'blocked',
            reason: `Agent ${f.agentId} is owned by ${f.ownerEvm}. That owner must approve the trustee from its own wallet.`,
          },
    walletBound
      ? {
          id: 'CONSENT',
          state: 'skipped',
          reason:
            'The identity already lists this account as its agent wallet.',
        }
      : f.consentPosted
        ? { id: 'CONSENT', state: 'done' }
        : holdsIdentity(f)
          ? { id: 'CONSENT', state: 'todo' }
          : {
              id: 'CONSENT',
              state: 'blocked',
              reason:
                'Only the identity owner account can post the consent message.',
            },
    { id: 'PAY', state: enrolled ? 'done' : 'todo' },
  ]
  let found = false
  return steps.map((s) => {
    if (s.state === 'todo' && !found) {
      found = true
      return { ...s, state: 'current' }
    }
    // A blocked step stops the line: nothing after it may be current.
    if (s.state === 'blocked') found = true
    return s
  })
}

export const allDone = (steps: ReadonlyArray<Step>) =>
  steps.every((s) => s.state === 'done' || s.state === 'skipped')

export const consentBody = (account: string, agentId: string) => {
  if (!AGENT_ID.test(agentId)) throw new Error('Invalid agent id')
  return {
    t: 'CONSENT',
    decision: 'ENROLL',
    agent: account,
    agentId,
    approve: true,
  } as const
}

/** True when a CONSENT message on the topic is the owner's ENROLL for exactly this agent and account. */
export function isEnrollConsent(
  raw: Record<string, unknown> | null,
  payer: string | null | undefined,
  owner: string,
  account: string,
  agentId: string,
): boolean {
  return (
    raw !== null &&
    payer === owner &&
    raw.t === 'CONSENT' &&
    raw.decision === 'ENROLL' &&
    raw.agent === account &&
    raw.agentId === agentId &&
    raw.approve === true
  )
}
