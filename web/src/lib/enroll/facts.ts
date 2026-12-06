import { queryOptions } from '@tanstack/react-query'
import {  isEnrollConsent } from './plan'
import type {EnrollFacts} from './plan';
import { apiGet } from '@/lib/api/client'
import { Enrollment } from '@/lib/api/schemas'
import { identityContract } from '@/lib/evm/erc8004'
import { HEDERA } from '@/lib/chains'
import {
  accountIdByEvm,
  getAccount,
  hbarAllowance,
  tokenAllowance,
  topicMessages,
} from '@/lib/mirror/client'
import { parseMessage } from '@/lib/mirror/hcs'

export type EnrollInputs = {
  account: string
  agentId: string
  trustee: string
  consentTopic: string | null
  hbarWanted: bigint
  usdcWanted: bigint
}

const lower = (s: string | null | undefined) => s?.toLowerCase() ?? null

/** Everything the step machine needs, read fresh from the mirror node and the identity registry. */
export async function loadFacts(
  i: EnrollInputs,
): Promise<EnrollFacts | { missingAgent: true }> {
  const identity = identityContract()
  const id = BigInt(i.agentId)
  const owner = await identity
    .getFunction('ownerOf')(id)
    .then(String)
    .catch(() => null)
  if (!owner) return { missingAgent: true }
  const [trustee, acct, approved, wallet, hbar, usdc, enrollment] =
    await Promise.all([
      getAccount(i.trustee),
      getAccount(i.account),
      identity.getFunction('getApproved')(id).then(String),
      identity
        .getFunction('getAgentWallet')(id)
        .then(String)
        .catch(() => null),
      hbarAllowance(i.account, i.trustee),
      tokenAllowance(i.account, i.trustee, HEDERA.usdcTokenId),
      apiGet(
        `/chapter/enrollments/${encodeURIComponent(i.account)}`,
        Enrollment,
      ).catch(() => null),
    ])
  const ownerAccount = await accountIdByEvm(owner)
  let consentPosted = false
  if (i.consentTopic && ownerAccount) {
    const msgs = await topicMessages(i.consentTopic, {
      limit: 100,
      order: 'desc',
    })
    consentPosted = msgs.some((m) =>
      isEnrollConsent(
        parseMessage(m.message),
        m.payer_account_id,
        ownerAccount,
        i.account,
        i.agentId,
      ),
    )
  }
  return {
    account: i.account,
    agentId: i.agentId,
    hbarWanted: i.hbarWanted,
    usdcWanted: i.usdcWanted,
    hbarGranted: hbar,
    usdcGranted: usdc,
    trusteeEvm: lower(trustee.evm_address) ?? '',
    accountEvm: lower(acct.evm_address),
    ownerEvm: owner.toLowerCase(),
    approvedEvm: approved.toLowerCase(),
    agentWalletEvm: lower(wallet),
    consentPosted,
    enrollmentStatus: enrollment?.status ?? null,
  }
}

export const enrollFactsQuery = (i: EnrollInputs | null) =>
  queryOptions({
    queryKey: [
      'enroll-facts',
      i && {
        ...i,
        hbarWanted: i.hbarWanted.toString(),
        usdcWanted: i.usdcWanted.toString(),
      },
    ],
    enabled: !!i,
    queryFn: () => loadFacts(i!),
    refetchInterval: 6_000,
    retry: 1,
  })
