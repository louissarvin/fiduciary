import { parseAbi } from 'viem';
import { CHAINLINK_HBAR_USD, CHAINLINK_MAX_AGE_SEC } from '../config/main-config.ts';
import { hederaPublic } from './evm/clients.ts';
import { exchangeRate } from './hedera/mirror.ts';

const feedAbi = parseAbi(['function latestRoundData() view returns (uint80, int256, uint256, uint256, uint80)']);

/** HBAR/USD as micro-USD per HBAR. Chainlink first (8 dp), mirror network rate if stale or unreachable. */
export async function hbarUsdMicro(): Promise<{ microUsdPerHbar: bigint; source: 'chainlink' | 'mirror' }> {
  try {
    const [, answer, , updatedAt] = await hederaPublic.readContract({
      address: CHAINLINK_HBAR_USD,
      abi: feedAbi,
      functionName: 'latestRoundData',
    });
    const age = Date.now() / 1000 - Number(updatedAt);
    if (answer > 0n && age <= CHAINLINK_MAX_AGE_SEC) return { microUsdPerHbar: answer / 100n, source: 'chainlink' };
  } catch {
    // fall through to the network rate
  }
  const { current_rate: r } = await exchangeRate();
  return { microUsdPerHbar: (BigInt(r.cent_equivalent) * 10_000n) / BigInt(r.hbar_equivalent), source: 'mirror' };
}

export const TINYBAR_PER_HBAR = 100_000_000n;

export const tinybarToUsdMicro = (tinybar: bigint, microUsdPerHbar: bigint) => (tinybar * microUsdPerHbar) / TINYBAR_PER_HBAR;

/** Tinybar for a USD-cent price at the mirror rate, rounded up; stable until the hourly rate expiry. */
export async function tinybarForCents(cents: bigint): Promise<bigint> {
  const { current_rate: r } = await exchangeRate();
  const num = cents * BigInt(r.hbar_equivalent) * TINYBAR_PER_HBAR;
  const den = BigInt(r.cent_equivalent);
  return (num + den - 1n) / den;
}

/** USDC micro-units to a 2 dp display string. */
export const fmtUsd = (micro: bigint) => {
  const neg = micro < 0n;
  const a = neg ? -micro : micro;
  return `${neg ? '-' : ''}${a / 1_000_000n}.${((a % 1_000_000n) / 10_000n).toString().padStart(2, '0')}`;
};
