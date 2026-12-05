// Deploys Uniswap CCA v2.1.0 (factory + CCALens) on Hedera testnet at the canonical addresses by replaying
// Uniswap's own Sepolia CREATE2 calls through the deterministic deployer, which Hedera testnet also has.
// Usage: bun scripts/cca-hedera-deploy.ts   (TRUSTEE pays; writes scripts/out/cca-hedera-deploy.json)
import { createPublicClient, createWalletClient, getContractAddress, http, sliceHex, type Address, type Hex } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { hederaTestnet, sepolia } from 'viem/chains';
import { z } from 'zod';
import { HEDERA_RPC, hashscan, mirrorTx } from './cca-hedera-lib.ts';

const env = z
  .object({ SEPOLIA_RPC_URL: z.url(), TRUSTEE_PRIVATE_KEY: z.string().regex(/^(0x)?[0-9a-fA-F]{64}$/) })
  .parse(process.env);
const hex = (k: string) => (k.startsWith('0x') ? k : `0x${k}`) as Hex;

const CREATE2_DEPLOYER: Address = '0x4e59b44847b379578588920cA78FbF26c0B4956C';
// Uniswap's Sepolia deployment txs (creator = CREATE2_DEPLOYER per Blockscout); calldata is salt ++ initcode.
const TARGETS = [
  { name: 'ContinuousClearingAuctionFactory', address: '0x000000001F26a0044BaA66024e7b6599c61963F8', sepoliaTx: '0x695f371d09d2dc98e4ee351402f6df0be5919ed4df4d6eef084a798d4f3d3581' },
  { name: 'CCALens', address: '0xc3C65F5453A3674aDb693cbdA3C842545cD30f53', sepoliaTx: '0xbfaec2db304b75eb9c1ef6ca3bec856813f4c7b3af72029d9d29792b38ddf6cf' }
] as const;

const sep = createPublicClient({ chain: sepolia, transport: http(env.SEPOLIA_RPC_URL, { retryCount: 3 }) });
const pub = createPublicClient({ chain: hederaTestnet, transport: http(HEDERA_RPC, { retryCount: 3 }) });
const trustee = createWalletClient({ account: privateKeyToAccount(hex(env.TRUSTEE_PRIVATE_KEY)), chain: hederaTestnet, transport: http(HEDERA_RPC) });

const out: Record<string, unknown> = { network: 'hedera-testnet', chainId: await pub.getChainId(), deployer: trustee.account.address, ranAt: new Date().toISOString() };
for (const t of TARGETS) {
  const tx = await sep.getTransaction({ hash: t.sepoliaTx });
  if (tx.to?.toLowerCase() !== CREATE2_DEPLOYER.toLowerCase()) throw new Error(`${t.name}: Sepolia tx is not a CREATE2 deployer call`);
  const salt = sliceHex(tx.input, 0, 32);
  const initcode = sliceHex(tx.input, 32);
  const predicted = getContractAddress({ opcode: 'CREATE2', from: CREATE2_DEPLOYER, salt, bytecode: initcode });
  if (predicted.toLowerCase() !== t.address.toLowerCase()) throw new Error(`${t.name}: replay predicts ${predicted}`);

  const existing = await pub.getCode({ address: t.address });
  let hash: Hex | null = null;
  if (!existing || existing === '0x') {
    const gas = ((await pub.estimateGas({ account: trustee.account, to: CREATE2_DEPLOYER, data: tx.input })) * 12n) / 10n;
    hash = await trustee.sendTransaction({ to: CREATE2_DEPLOYER, data: tx.input, gas });
    const rc = await pub.waitForTransactionReceipt({ hash, timeout: 180_000 });
    if (rc.status !== 'success') throw new Error(`${t.name}: deploy reverted ${hash}`);
    console.log(`${t.name} deployed`, { hash, gasUsed: rc.gasUsed, hbar: Number(rc.gasUsed * rc.effectiveGasPrice) / 1e18 });
  } else console.log(`${t.name} already at ${t.address}`);

  const [hCode, sCode] = await Promise.all([pub.getCode({ address: t.address }), sep.getCode({ address: t.address })]);
  const identical = !!hCode && hCode === sCode;
  if (!identical) throw new Error(`${t.name}: Hedera runtime code differs from Sepolia`);
  const ts = hash ? await mirrorTx(hash) : null;
  out[t.name] = {
    address: t.address,
    sepoliaSourceTx: t.sepoliaTx,
    salt,
    initcodeBytes: (initcode.length - 2) / 2,
    runtimeBytes: (hCode!.length - 2) / 2,
    runtimeIdenticalToSepolia: identical,
    tx: hash,
    hederaTxId: ts?.transactionId ?? null,
    hashscan: ts ? hashscan(ts.timestamp) : null,
    contract: `https://hashscan.io/testnet/contract/${t.address}`
  };
}
console.log(JSON.stringify(out, null, 2));
await Bun.write(`${import.meta.dir}/out/cca-hedera-deploy.json`, `${JSON.stringify(out, null, 2)}\n`);
