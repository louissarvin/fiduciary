import type { Address, Hex } from 'viem';
import type { Line } from './waterfall.ts';

// Pure payee and successor checks; close.ts feeds them mirror and RPC reads.

export type PayLine = Omit<Line, 'role'> & { role: Line['role'] | 'FLOAT' | 'ESCROW'; escrowFor?: string; escrowReason?: string };

export type PayeeAccount = {
  deleted?: boolean | null;
  receiver_sig_required?: boolean | null;
  max_automatic_token_associations?: number | null;
} | null;

/** Why a transfer to `account` would fail and sink the whole atomic batch, or null. */
export function unpayable(x: { account: string; acct: PayeeAccount; usdc: boolean; usdcAssociated: boolean }): string | null {
  if (!/^0\.0\.\d+$/.test(x.account)) return 'no Hedera account';
  if (!x.acct) return 'account not on mirror';
  if (x.acct.deleted) return 'account deleted';
  // Deposits then need the receiver's own signature, which the trustee cannot add.
  if (x.acct.receiver_sig_required) return 'receiver signature required';
  if (x.usdc && !x.usdcAssociated) {
    const slots = x.acct.max_automatic_token_associations ?? 0;
    if (slots !== -1 && slots <= 0) return 'not associated with USDC';
  }
  return null;
}

/** Sends each unpayable line to the trustee as ESCROW, recording who it was owed to. */
export function escrowUnpayable(lines: PayLine[], reasons: Map<string, string | null>, trustee: string): PayLine[] {
  return lines.map((l) => {
    const reason = l.account === trustee ? null : (reasons.get(l.account) ?? null);
    return reason ? { ...l, account: trustee, role: 'ESCROW', escrowFor: l.account, escrowReason: reason } : l;
  });
}

const DELEGATION = /^0xef0100[0-9a-fA-F]{40}$/;

/**
 * Why the Sepolia winner must not receive the identity on Hedera, or null. Only an EOA's key controls the
 * same address on both chains; a missing Hedera account is fine (an ECDSA alias auto-creates, HIP-583).
 */
export function successorUnsafe(x: { to: Address; sepoliaCode: Hex | undefined; hederaContract: boolean; hederaAccount: { deleted?: boolean | null } | null }) {
  if (/^0x0{24}/i.test(x.to)) return 'successor is a long-zero address';
  // EIP-7702 delegated EOAs are still controlled by their key.
  if (x.sepoliaCode && x.sepoliaCode !== '0x' && !DELEGATION.test(x.sepoliaCode)) return 'successor is a contract on Sepolia';
  if (x.hederaContract) return 'successor address is a contract on Hedera';
  if (x.hederaAccount?.deleted) return 'successor Hedera account is deleted';
  return null;
}
