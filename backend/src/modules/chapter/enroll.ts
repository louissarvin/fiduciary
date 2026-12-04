import { env, USDC_TOKEN_ID } from '../../config/main-config.ts';
import { TRUSTEE } from '../../lib/hedera/operators.ts';
import { accountByEvm, accountEvmAddresses, cryptoAllowances, getAccount, getTopic, tokenAllowances } from '../../lib/hedera/mirror.ts';
import { getAgentWallet, getApproved, ownerOf } from '../../lib/evm/erc8004.ts';
import { findEnrollConsent } from './consents.ts';
import type { Log } from './lock.ts';

export type EnrollInput = {
  payer: string;
  accountId: string;
  agentId: string;
  hbarAllowanceTinybars: string;
  usdcAllowanceAtomic: string;
  ledgerTopicId: string;
};

export type EnrollCheck = {
  ok: boolean;
  reasons: string[];
  checks: Record<'payer' | 'hbarAllowance' | 'usdcAllowance' | 'identityApproval' | 'identityBinding' | 'ledgerTopic', boolean>;
  owner: string | null;
  ownerAccount: string | null;
  /** How the identity owner bound agentId to accountId. */
  binding: 'AGENT_WALLET' | 'OWNER_CONSENT' | null;
};

const ZERO = '0x0000000000000000000000000000000000000000';
const MIRROR_LAG_TRIES = 4;
const MIRROR_LAG_WAIT_MS = 2_500;

/** Allowance rows lag the approval by a few seconds; retry while any is missing (spec 03 step 4). */
async function allowancesWithRetry(account: string, wantHbar: bigint, wantUsdc: bigint) {
  let hbar = 0n;
  let usdc = 0n;
  for (let i = 0; i < MIRROR_LAG_TRIES; i++) {
    const [h, t] = await Promise.all([
      wantHbar > 0n ? cryptoAllowances(account, TRUSTEE.id) : Promise.resolve([]),
      wantUsdc > 0n ? tokenAllowances(account, TRUSTEE.id, USDC_TOKEN_ID) : Promise.resolve([]),
    ]);
    hbar = BigInt(h.find((a) => a.spender === TRUSTEE.id)?.amount ?? 0);
    usdc = BigInt(t.find((a) => a.spender === TRUSTEE.id && a.token_id === USDC_TOKEN_ID)?.amount ?? 0);
    if (hbar >= wantHbar && usdc >= wantUsdc) break;
    if (i < MIRROR_LAG_TRIES - 1) await Bun.sleep(MIRROR_LAG_WAIT_MS);
  }
  return { hbar, usdc };
}

async function identity(agentId: bigint) {
  try {
    const [owner, approved, wallet] = await Promise.all([ownerOf(agentId), getApproved(agentId), getAgentWallet(agentId).catch(() => null)]);
    return { owner: owner.toLowerCase(), approved: approved.toLowerCase(), wallet: wallet?.toLowerCase() ?? null };
  } catch {
    return null; // nonexistent token reverts
  }
}

export const enrollConsentBody = (agent: string, agentId: string) => ({ t: 'CONSENT', decision: 'ENROLL', agent, agentId, approve: true });

/**
 * ERC-8004 proof that the identity owner put agentId behind this account: either the registry's
 * agentWallet (wallet-signed, cleared on transfer) is one of the account's EVM addresses, or the
 * owner's Hedera account paid an ENROLL consent on the CONSENT topic naming both.
 */
export async function identityBinding(
  i: { accountId: string; agentId: string; wallet: string | null; ownerAccount: string | null },
  log: Log,
  deps = { getAccount, findEnrollConsent },
) {
  if (i.wallet && i.wallet.toLowerCase() !== ZERO) {
    const acct = await deps.getAccount(i.accountId);
    if (acct && accountEvmAddresses(acct).has(i.wallet.toLowerCase())) return 'AGENT_WALLET' as const;
  }
  if (i.ownerAccount && (await deps.findEnrollConsent(i.accountId, i.agentId, i.ownerAccount, log))) return 'OWNER_CONSENT' as const;
  return null;
}

/** On-chain enrollment checks. Every failing check yields one precise reason for the 422. */
export async function checkEnrollment(i: EnrollInput, log: Log): Promise<EnrollCheck> {
  const reasons: string[] = [];
  const wantHbar = BigInt(i.hbarAllowanceTinybars);
  const wantUsdc = BigInt(i.usdcAllowanceAtomic);

  const payer = i.payer === i.accountId;
  if (!payer) reasons.push(`payment must come from ${i.accountId}; it came from ${i.payer}`);

  const [allow, id, topic] = await Promise.all([allowancesWithRetry(i.accountId, wantHbar, wantUsdc), identity(BigInt(i.agentId)), getTopic(i.ledgerTopicId)]);

  const hbarAllowance = allow.hbar >= wantHbar;
  if (!hbarAllowance) reasons.push(`HBAR allowance to trustee ${TRUSTEE.id} is ${allow.hbar} tinybar on the mirror, expected at least ${wantHbar}`);
  const usdcAllowance = allow.usdc >= wantUsdc;
  if (!usdcAllowance) reasons.push(`USDC ${USDC_TOKEN_ID} allowance to trustee ${TRUSTEE.id} is ${allow.usdc} on the mirror, expected at least ${wantUsdc}`);

  let identityApproval = false;
  let ownerAccount: string | null = null;
  let binding: EnrollCheck['binding'] = null;
  if (!id) reasons.push(`ERC-8004 agent ${i.agentId} not found on the identity registry`);
  else {
    identityApproval = id.approved === TRUSTEE.evm.toLowerCase();
    if (!identityApproval) reasons.push(`ERC-8004 getApproved(${i.agentId}) is ${id.approved}; the owner must approve trustee ${TRUSTEE.evm}`);
    ownerAccount = await accountByEvm(id.owner).catch(() => null);
    binding = await identityBinding({ accountId: i.accountId, agentId: i.agentId, wallet: id.wallet, ownerAccount }, log);
    if (!binding) {
      reasons.push(
        ownerAccount
          ? `ERC-8004 agent ${i.agentId} is not bound to ${i.accountId}: set its agentWallet to this account, or have owner ${ownerAccount} post ${JSON.stringify(enrollConsentBody(i.accountId, i.agentId))} to CONSENT topic ${env.HCS_CONSENT_TOPIC_ID ?? '(not configured)'}`
          : `ERC-8004 agent ${i.agentId} is not bound to ${i.accountId}: set its agentWallet to this account (owner ${id.owner} has no Hedera account for a CONSENT message)`,
      );
    }
  }

  let ledgerTopic = false;
  if (!topic) reasons.push(`ledger topic ${i.ledgerTopicId} not found`);
  else if (!topic.submit_key) reasons.push(`ledger topic ${i.ledgerTopicId} has no submit key, so anyone can write the agent's books`);
  else ledgerTopic = true;

  return {
    ok: reasons.length === 0,
    reasons,
    checks: { payer, hbarAllowance, usdcAllowance, identityApproval, identityBinding: binding !== null, ledgerTopic },
    owner: id?.owner ?? null,
    ownerAccount,
    binding,
  };
}
