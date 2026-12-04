import { NEUTRAL_ROOTS } from '../../config/main-config.ts';
import type { Leg } from '../audit/books.ts';
import { HBAR, USDC, isSystem } from '../audit/constants.ts';

export type EquityIn = { member: string; txId: string; ts: string; asset: 'HBAR' | 'USDC'; amountAtomic: string; from: string };

// Fee and reward accounts are neutral roots too, but money from them is never owner funding.
export const faucetFunders = () => new Set([...NEUTRAL_ROOTS].filter((a) => !isSystem(a)));

/**
 * Owner funding of `member`: plain inbound HBAR/USDC whose every sender is a faucet or a declared owner account.
 * Sales, estate distributions, allowance pulls, rewards and token mints never qualify.
 */
export function equityLegs(member: string, legs: Leg[], funders: Set<string>): EquityIn[] {
  return legs
    .filter(
      (l) =>
        l.dir === 'IN' &&
        l.kind === 'TRANSFER_IN' &&
        (l.asset === HBAR || l.asset === USDC) &&
        (l.txType === 'CRYPTOTRANSFER' || l.txType === 'CRYPTOCREATEACCOUNT') &&
        !['fiduciary:distribution', 'staking-reward', 'allowance-pull'].includes(l.rail ?? '') &&
        l.counterparties.length > 0 &&
        l.counterparties.every((c) => funders.has(c)),
    )
    .map((l) => ({ member, txId: l.txId, ts: l.ts, asset: l.asset === HBAR ? ('HBAR' as const) : ('USDC' as const), amountAtomic: l.amount, from: l.counterparties.join(',') }));
}
