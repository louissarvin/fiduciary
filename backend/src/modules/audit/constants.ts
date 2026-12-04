import { FACILITATOR_PAYERS, NEUTRAL_ROOTS, USDC_TOKEN_ID, env } from '../../config/main-config.ts';

export const HBAR = '0.0.0';
export const USDC = USDC_TOKEN_ID;

export const FACILITATOR_NAMES: Record<string, string> = {
  '0.0.9185802': 'x402.org',
  '0.0.7162784': 'blocky402',
  '0.0.9839454': 'launa',
};
// Pays every ETHEREUMTRANSACTION seen on testnet (Hashio relay operator); the EVM sender bears the fee.
export const RELAYS = new Set(['0.0.7314364']);

// Fiduciary pays test buys and estate distributions to everyone, so it must never bridge two accounts.
export const FIDUCIARY_OPERATORS = new Set([env.AUDITOR_ACCOUNT_ID, env.TRUSTEE_ACCOUNT_ID]);

export const accountNum = (id: string) => Number(id.split('.')[2]);
// Node, fee collection and reward accounts.
export const isSystem = (id: string) => accountNum(id) >= 3 && accountNum(id) < 1000;
export const isFacilitator = (id: string) => FACILITATOR_PAYERS.has(id);
export const isNeutral = (id: string) => NEUTRAL_ROOTS.has(id) || isFacilitator(id) || RELAYS.has(id) || FIDUCIARY_OPERATORS.has(id) || isSystem(id);

/** Inbound HBAR below this is dust, not funding (anyone can send 1 tinybar to anyone). */
export const DUST_TINYBAR = 1_000_000n;

/** Consensus timestamp `secs.nanos` to seconds as a float; precise enough for gaps and windows. */
export const tsSec = (s: string) => Number(s);

// A self-audit pays no x402 fee, so feeTxId carries `self:<member>+<member>:<iso>` instead of a settlement tx id.
export const SELF_PREFIX = 'self:';
export type AuditSource = 'SELF' | 'PAID';
export const auditSource = (feeTxId: string): AuditSource => (feeTxId.startsWith(SELF_PREFIX) ? 'SELF' : 'PAID');
export const selfFeeTxId = (members: string[], at = new Date()) => `${SELF_PREFIX}${members.join('+')}:${at.toISOString()}`;

/** Member accounts encoded in a self-audit marker; empty for paid audits or a malformed marker. */
export function selfMembers(feeTxId: string): string[] {
  if (!feeTxId.startsWith(SELF_PREFIX)) return [];
  const ids = feeTxId.slice(SELF_PREFIX.length).split(':')[0]!.split('+');
  return ids.every((id) => /^0\.0\.\d{1,10}$/.test(id)) ? ids : [];
}
