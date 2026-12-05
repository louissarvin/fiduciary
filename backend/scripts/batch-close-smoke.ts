// Live HIP-551 close on testnet with tiny amounts: a throwaway estate keyed by TRUSTEE pays 3 lines
// (TRUSTEE fee, HAIKU_DESK, HAIKU_OWNER) after a TRUSTEE top-up inner. With `nft`, HAIKU_OWNER registers a
// throwaway ERC-8004 agent, approves TRUSTEE, and the last inner transfers it to HAIKU_DESK's EVM address.
// Usage: bun scripts/batch-close-smoke.ts [nft]
import { AccountCreateTransaction, Hbar } from '@hiero-ledger/sdk';
import { createWalletClient, http, parseAbi, parseEventLogs, type Address, type Hex } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { z } from 'zod';
import { env, ERC8004_IDENTITY, USDC_TOKEN_ID } from '../src/config/main-config.ts';
import { TRUSTEE, closeOperators } from '../src/lib/hedera/operators.ts';
import { hederaPublic, hederaTestnet } from '../src/lib/evm/clients.ts';
import { getApproved, ownerOf, preflightIdentityTransfer, transferFromCalldata } from '../src/lib/evm/erc8004.ts';
import { getAccount } from '../src/lib/hedera/mirror.ts';
import { toMirrorTxId, hashscanTx } from '../src/lib/hedera/ids.ts';
import { buildCloseBatch, executeBatch, planInners, type PayoutLine } from '../src/modules/settlement/batch.ts';
import { mirrorInnerStatuses } from '../src/modules/settlement/receipts.ts';

const extra = z
  .object({
    HAIKU_DESK_ACCOUNT_ID: z.string().regex(/^0\.0\.\d+$/),
    HAIKU_DESK_PRIVATE_KEY: z.string().regex(/^(0x)?[0-9a-fA-F]{64}$/),
    HAIKU_OWNER_ACCOUNT_ID: z.string().regex(/^0\.0\.\d+$/),
    HAIKU_OWNER_PRIVATE_KEY: z.string().regex(/^(0x)?[0-9a-fA-F]{64}$/)
  })
  .parse(process.env);
const hex = (k: string) => (k.startsWith('0x') ? k : `0x${k}`) as Hex;
const withNft = process.argv.slice(2).includes('nft');

try {
  // Estate-like account: TRUSTEE key without alias (TRUSTEE already owns the alias), 0.1 HBAR.
  const create = await new AccountCreateTransaction()
    .setKeyWithoutAlias(TRUSTEE.key.publicKey)
    .setInitialBalance(Hbar.fromTinybars('10000000'))
    .setAccountMemo('fiduciary:smoke-estate')
    .execute(TRUSTEE.client);
  const estate = (await create.getReceipt(TRUSTEE.client)).accountId!.toString();
  console.log(`estate ${estate} created in ${create.transactionId}`);

  let nftCalldata: Hex | undefined;
  let agentId: bigint | undefined;
  const successor = privateKeyToAccount(hex(extra.HAIKU_DESK_PRIVATE_KEY)).address;
  if (withNft) {
    const owner = createWalletClient({ account: privateKeyToAccount(hex(extra.HAIKU_OWNER_PRIVATE_KEY)), chain: hederaTestnet, transport: http(env.HEDERA_RPC_URL) });
    const idAbi = parseAbi([
      'function register() returns (uint256 agentId)',
      'function approve(address to, uint256 tokenId)',
      'event Registered(uint256 indexed agentId, string agentURI, address indexed owner)'
    ]);
    const reg = await owner.writeContract({ address: ERC8004_IDENTITY, abi: idAbi, functionName: 'register' });
    const rc = await hederaPublic.waitForTransactionReceipt({ hash: reg, timeout: 60_000 });
    const [ev] = parseEventLogs({ abi: idAbi, eventName: 'Registered', logs: rc.logs });
    if (rc.status !== 'success' || !ev) throw new Error(`register failed ${reg}`);
    agentId = ev.args.agentId;
    const appr = await owner.writeContract({ address: ERC8004_IDENTITY, abi: idAbi, functionName: 'approve', args: [TRUSTEE.evm, agentId] });
    const rc2 = await hederaPublic.waitForTransactionReceipt({ hash: appr, timeout: 60_000 });
    if (rc2.status !== 'success') throw new Error(`approve failed ${appr}`);
    console.log(`agent ${agentId} registered by HAIKU_OWNER (${reg}), approved TRUSTEE (${appr}); getApproved ${await getApproved(agentId)}`);
    const from = (await ownerOf(agentId)) as Address;
    const pre = await preflightIdentityTransfer(TRUSTEE.evm, from, successor, agentId);
    console.log('preflight', pre);
    if (pre.ok) nftCalldata = transferFromCalldata(from, successor, agentId);
  } else {
    console.log('NFT inner skipped (pass `nft` to register a throwaway agent)');
  }

  const lines: PayoutLine[] = [
    { account: TRUSTEE.id, usdcMicro: 0n, tinybar: 100_000n },
    { account: extra.HAIKU_DESK_ACCOUNT_ID, usdcMicro: 0n, tinybar: 200_000n },
    { account: extra.HAIKU_OWNER_ACCOUNT_ID, usdcMicro: 0n, tinybar: 300_000n }
  ];
  const specs = planInners({ caseId: 'smoke', tag: Date.now().toString(36), lines, topupTinybar: 50_000n, nftCalldata });
  const identityContract = ((await (await fetch(`${env.MIRROR_URL}/api/v1/contracts/${ERC8004_IDENTITY}`)).json()) as { contract_id: string }).contract_id;
  const built = await buildCloseBatch({
    client: TRUSTEE.client,
    batchKey: TRUSTEE.key,
    trustee: TRUSTEE.id,
    estate,
    usdcTokenId: USDC_TOKEN_ID,
    identityContract,
    lines,
    specs
  });
  console.log(`batch ${built.outerId}: ${specs.length} inners, ${built.bytes} bytes signed`);
  const outcome = await executeBatch(TRUSTEE.client, built, mirrorInnerStatuses);
  console.log(`outer ${outcome.outerId} ${outcome.status} ${hashscanTx(toMirrorTxId(outcome.outerId)!)}`);
  outcome.inners.forEach((r, i) => console.log(`  inner ${i + 1} ${specs[i]!.kind.padEnd(6)} ${r.txId} ${r.status}`));

  await Bun.sleep(5_000);
  const after = await getAccount(estate);
  console.log(`estate balance after: ${after?.balance.balance} tinybar (expected ${10_000_000 + 50_000 - 600_000})`);
  if (agentId !== undefined) console.log(`agent ${agentId} owner now ${await ownerOf(agentId)} (successor ${successor})`);
} finally {
  closeOperators();
}
