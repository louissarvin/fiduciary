import type { Hex } from 'viem';

export const HEDERA_RPC = 'https://testnet.hashio.io/api';
const MIRROR = 'https://testnet.mirrornode.hedera.com/api/v1';

export const hashscan = (consensusTimestamp: string) => `https://hashscan.io/testnet/transaction/${consensusTimestamp}`;

/** Consensus timestamp and Hedera transaction id of an EVM tx hash; the mirror node trails consensus by a few seconds. */
export async function mirrorTx(hash: Hex): Promise<{ timestamp: string; transactionId: string | null }> {
  for (let i = 0; i < 15; i++) {
    const r = await fetch(`${MIRROR}/contracts/results/${hash}`);
    if (r.ok) {
      const { timestamp } = (await r.json()) as { timestamp: string };
      const t = await fetch(`${MIRROR}/transactions?timestamp=${timestamp}`);
      const tx = t.ok ? ((await t.json()) as { transactions: { transaction_id: string }[] }).transactions[0] : undefined;
      return { timestamp, transactionId: tx?.transaction_id ?? null };
    }
    await Bun.sleep(2_000);
  }
  throw new Error(`mirror node has no record of ${hash}`);
}
