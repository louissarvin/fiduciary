import { encodeFunctionData, erc20Abi, type Address } from 'viem';
import { HEDERA_TESTNET_USDC } from '../src/modules/settlement/cca-chain.ts';
import { revertReason, type Pub } from '../src/modules/settlement/cca.ts';
import { mirror } from '../src/lib/hedera/mirror.ts';

// USDC treasury 0.0.5176 (mirror /tokens/0.0.429274); holds USDC, so a simulated transfer from it only fails on the receiver side.
export const USDC_TREASURY: Address = '0x0000000000000000000000000000000000001438';

/** eth_call of USDC transfer(to, 1) from the treasury; the mirror simulator applies HIP-904 auto-association. */
export async function simulateUsdcIn(pub: Pub, to: Address) {
  const data = encodeFunctionData({ abi: erc20Abi, functionName: 'transfer', args: [to, 1n] });
  try {
    const r = await pub.call({ account: USDC_TREASURY, to: HEDERA_TESTNET_USDC, data });
    return { to, ok: true, result: r.data ?? null };
  } catch (e) {
    return { to, ok: false, error: revertReason(e) };
  }
}

export type MirrorContract = { contract_id: string; evm_address: string; admin_key: { _type: string; key: string } | null; auto_renew_account: string | null };
type MirrorAcct = { account: string; max_automatic_token_associations: number };

/** Mirror view of a contract's Hedera account; retries while the mirror catches up with consensus. */
export async function contractInfo(address: Address) {
  for (let i = 0; i < 15; i++) {
    const [c, a] = await Promise.all([mirror<MirrorContract>(`/api/v1/contracts/${address}`), mirror<MirrorAcct>(`/api/v1/accounts/${address}`)]);
    if (c && a) {
      return {
        contractId: c.contract_id,
        evmAddress: c.evm_address,
        adminKey: c.admin_key,
        autoRenewAccount: c.auto_renew_account,
        maxAutomaticTokenAssociations: a.max_automatic_token_associations
      };
    }
    await Bun.sleep(2_000);
  }
  throw new Error(`mirror has no contract ${address}`);
}
