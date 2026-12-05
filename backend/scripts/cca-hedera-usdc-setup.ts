// One-time setup so Hedera CCAs can hold HTS USDC (0.0.429274). An EVM-created contract inherits
// maxAutomaticTokenAssociations from its creator (hiero SynthTxnUtils.synthContractCreationFromParent) and a top-level
// EVM create gets 0, so the canonical factory and all its auctions get 0 and USDC transfers in fail TOKEN_NOT_ASSOCIATED.
// The only keyless way to get -1 is a HAPI ContractCreate (HIP-904). Stages, each idempotent via the out file:
//   deployer  HAPI ContractCreate of the Arachnid deterministic-deployer bytecode, -1 auto-associations, no admin key (~23 HBAR)
//   probe     CREATE2 AutoAssocProbe through it (2 levels, like factory -> auction), mirror check, USDC eth_call (<1 HBAR)
//   factory   replay Uniswap's exact factory CREATE2 calldata through it, runtime must equal the canonical factory (~10 HBAR)
//   verify    read-only: the settlement create-path gates (config, factory/trustee readiness, hook in USDC 6 dp) pass live
// Usage: bun scripts/cca-hedera-usdc-setup.ts deployer|probe|factory|verify   (TRUSTEE pays; writes scripts/out/cca-hedera-usdc-setup.json)
import { ContractCreateTransaction, Hbar } from '@hiero-ledger/sdk';
import { concatHex, createPublicClient, erc20Abi, createWalletClient, getContractAddress, hexToBytes, http, parseAbi, sliceHex, type Address, type Hex } from 'viem';
import { sepolia } from 'viem/chains';
import { env } from '../src/config/main-config.ts';
import { hederaPublic, hederaTestnet, trusteeEvmAccount } from '../src/lib/evm/clients.ts';
import { TRUSTEE, closeOperators } from '../src/lib/hedera/operators.ts';
import { CCA } from '../src/modules/settlement/cca-params.ts';
import { verifyHook, type Pub } from '../src/modules/settlement/cca.ts';
import { HEDERA_TESTNET_USDC, ccaConfig, fromUsdMicro, hederaFactoryFor } from '../src/modules/settlement/cca-chain.ts';
import { assertHtsReady } from '../src/modules/settlement/auction.ts';
import { hashscan, mirrorTx } from './cca-hedera-lib.ts';
import { contractInfo, simulateUsdcIn } from './cca-hedera-usdc-lib.ts';
import probeArtifact from '../../contracts/out/AutoAssocProbe.sol/AutoAssocProbe.json' with { type: 'json' };

const OUT = `${import.meta.dir}/out/cca-hedera-usdc-setup.json`;
const ARACHNID: Address = '0x4e59b44847b379578588920cA78FbF26c0B4956C';
// Arachnid deterministic-deployment-proxy constructor: copy the 69-byte runtime that follows and return it.
const ARACHNID_INIT_PREFIX: Hex = '0x604580600e600039806000f350fe';
const FACTORY_SEPOLIA_TX: Hex = '0x695f371d09d2dc98e4ee351402f6df0be5919ed4df4d6eef084a798d4f3d3581';
const PROBE_SALT: Hex = `0x${'00'.repeat(31)}01`;

const stage = process.argv[2];
if (!['deployer', 'probe', 'factory', 'verify'].includes(stage ?? '')) throw new Error('usage: deployer|probe|factory|verify');
const pub = hederaPublic as unknown as Pub;
const trustee = createWalletClient({ account: trusteeEvmAccount, chain: hederaTestnet, transport: http(env.HEDERA_RPC_URL) });
const out: Record<string, any> = (await Bun.file(OUT).exists()) ? await Bun.file(OUT).json() : { network: 'hedera-testnet', payer: TRUSTEE.id };
const save = () => Bun.write(OUT, `${JSON.stringify(out, null, 2)}\n`);
const hbar = async () => Number(await pub.getBalance({ address: trustee.account.address })) / 1e18;

/** Relayed CREATE2 through the deployer; returns tx facts. */
async function viaDeployer(label: string, deployer: Address, salt: Hex, initcode: Hex) {
  const data = concatHex([salt, initcode]);
  const gas = ((await pub.estimateGas({ account: trustee.account, to: deployer, data })) * 12n) / 10n;
  const hash = await trustee.sendTransaction({ to: deployer, data, gas });
  const rc = await pub.waitForTransactionReceipt({ hash, timeout: 180_000 });
  if (rc.status !== 'success') throw new Error(`CREATE2 via deployer reverted ${hash}`);
  const m = await mirrorTx(hash);
  if (!m.transactionId) throw new Error(`no Hedera tx id for ${hash}`);
  return { label, tx: hash, hederaTxId: m.transactionId, hashscan: hashscan(m.timestamp), gasUsed: rc.gasUsed.toString(), hbar: Number(rc.gasUsed * rc.effectiveGasPrice) / 1e18 };
}

try {
  const before = await hbar();
  if (stage === 'deployer') {
    if (out.deployer) throw new Error(`deployer already at ${out.deployer.address}`);
    const runtime = await pub.getCode({ address: ARACHNID });
    if (!runtime || (runtime.length - 2) / 2 !== 0x45) throw new Error('unexpected Arachnid runtime on Hedera');
    // Inline initcode (no file fees); no admin key, so the contract's key is its own contract id.
    const tx = await new ContractCreateTransaction()
      .setBytecode(hexToBytes(concatHex([ARACHNID_INIT_PREFIX, runtime])))
      .setGas(150_000)
      .setMaxAutomaticTokenAssociations(-1)
      .setContractMemo('fiduciary CCA auto-association deployer')
      .setMaxTransactionFee(new Hbar(40))
      .execute(TRUSTEE.client);
    const rc = await tx.getReceipt(TRUSTEE.client);
    const record = await tx.getRecord(TRUSTEE.client);
    const id = rc.contractId!;
    const address = `0x${id.toEvmAddress()}` as Address;
    const info = await contractInfo(address);
    const code = await pub.getCode({ address });
    out.deployer = {
      label: 'auto-association deployer (HAPI ContractCreate)',
      hapiContractId: id.toString(),
      address,
      hederaTxId: tx.transactionId.toString(),
      hashscan: `https://hashscan.io/testnet/transaction/${record.consensusTimestamp.toString()}`,
      chargedHbar: record.transactionFee.toBigNumber().toNumber(),
      runtimeIdenticalToArachnid: code === runtime,
      ...info
    };
  } else if (stage === 'probe') {
    const deployer = out.deployer?.address as Address | undefined;
    if (!deployer) throw new Error('run the deployer stage first');
    const initcode = probeArtifact.bytecode.object as Hex;
    const probe = getContractAddress({ opcode: 'CREATE2', from: deployer, salt: PROBE_SALT, bytecode: initcode });
    const sent = (await pub.getCode({ address: probe })) ? null : await viaDeployer('auto-association probe (CREATE2 via deployer)', deployer, PROBE_SALT, initcode);
    const child = await pub.readContract({ address: probe, abi: parseAbi(['function child() view returns (address)']), functionName: 'child' });
    out.probe = {
      ...sent,
      probe: { address: probe, ...(await contractInfo(probe)) },
      child: { address: child, ...(await contractInfo(child)) },
      usdcSimulation: { child: await simulateUsdcIn(pub, child), controlCanonicalAuction: await simulateUsdcIn(pub, '0xC1D45F9b6340CdAf84BC7518D3905a218f7e27C7') }
    };
  } else if (stage === 'verify') {
    const cfg = ccaConfig({ ...process.env, CCA_CHAIN: 'hedera', CCA_HEDERA_CURRENCY: HEDERA_TESTNET_USDC, CCA_HEDERA_CURRENCY_KIND: 'usd-stable' });
    if (!cfg.ok) throw new Error(cfg.reason);
    const f = hederaFactoryFor(HEDERA_TESTNET_USDC);
    if (!f.ok || !f.factory || f.factory.toLowerCase() !== String(out.factory?.address).toLowerCase()) throw new Error('settlement factory constant does not match the deployed factory');
    await assertHtsReady(pub, f.factory, trustee.account.address);
    const decimals = await pub.readContract({ address: HEDERA_TESTNET_USDC, abi: erc20Abi, functionName: 'decimals' });
    const minAtomic = fromUsdMicro(cfg.minBidMicro, { decimals });
    await verifyHook(pub, cfg.validationHook, minAtomic, 'CCA_HEDERA_VALIDATION_HOOK');
    out.verify = { at: new Date().toISOString(), factory: f.factory, currency: HEDERA_TESTNET_USDC, kind: cfg.currency?.kind, decimals, validationHook: cfg.validationHook, hookMinAtomic: minAtomic.toString(), htsReady: true, hookOk: true };
  } else {
    const deployer = out.deployer?.address as Address | undefined;
    if (!deployer) throw new Error('run the deployer stage first');
    const sep = createPublicClient({ chain: sepolia, transport: http(env.SEPOLIA_RPC_URL, { retryCount: 3 }) });
    const src = await sep.getTransaction({ hash: FACTORY_SEPOLIA_TX });
    if (src.to?.toLowerCase() !== ARACHNID.toLowerCase()) throw new Error('Sepolia factory tx is not a deployer call');
    const salt = sliceHex(src.input, 0, 32);
    const initcode = sliceHex(src.input, 32);
    const factory = getContractAddress({ opcode: 'CREATE2', from: deployer, salt, bytecode: initcode });
    const sent = (await pub.getCode({ address: factory })) ? null : await viaDeployer('USDC CCA factory (canonical bytecode, CREATE2 via deployer)', deployer, salt, initcode);
    const [mine, canonical] = await Promise.all([pub.getCode({ address: factory }), pub.getCode({ address: CCA.factory })]);
    if (!mine || mine !== canonical) throw new Error('factory runtime differs from the canonical factory');
    out.factory = {
      ...sent,
      address: factory,
      sepoliaSourceTx: FACTORY_SEPOLIA_TX,
      salt,
      runtimeIdenticalToCanonical: true,
      ...(await contractInfo(factory)),
      usdcSimulation: { factory: await simulateUsdcIn(pub, factory), controlCanonicalFactory: await simulateUsdcIn(pub, CCA.factory) }
    };
  }
  if (stage !== 'verify') out[`${stage}TrusteeHbarSpent`] = before - (await hbar());
  await save();
  console.log(JSON.stringify(out, null, 2));
} finally {
  await closeOperators();
}
