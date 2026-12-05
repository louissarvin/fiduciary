// Spec 10 check 2, forced failure: a live HIP-551 batch whose second inner must fail reverts the first.
// TRUSTEE creates a throwaway estate (TRUSTEE key, 1 HBAR). Inner 1 tops it up by 0.01 HBAR (valid alone);
// inner 2 pays 5 HBAR out of it (more than it holds). The mirror must show the batch failed, no inner leg on
// the estate, and the estate still at exactly 1 HBAR. The estate is then deleted back to TRUSTEE.
// Usage (backend/): bun scripts/batch-revert-smoke.ts
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { AccountCreateTransaction, AccountDeleteTransaction, AccountId, Hbar } from '@hiero-ledger/sdk';
import { USDC_TOKEN_ID } from '../src/config/main-config.ts';
import { TRUSTEE, closeOperators } from '../src/lib/hedera/operators.ts';
import { getAccount, getTransaction } from '../src/lib/hedera/mirror.ts';
import { hashscanTx, toMirrorTxId } from '../src/lib/hedera/ids.ts';
import { buildCloseBatch, executeBatch, planInners } from '../src/modules/settlement/batch.ts';
import { mirrorInnerStatuses } from '../src/modules/settlement/receipts.ts';
import { batchRevertProof } from '../src/modules/settlement/revert-proof.ts';

const INITIAL = 100_000_000n; // 1 HBAR
const TOPUP = 1_000_000n; // 0.01 HBAR, would succeed on its own
const OVERDRAW = 500_000_000n; // 5 HBAR, more than the estate holds

// The account endpoint's balance is current even when its timestamp field lags; wait for the batch on the mirror first.
const mirrorBalance = async (account: string) => {
  await Bun.sleep(6_000);
  const a = await getAccount(account);
  if (!a) throw new Error(`${account} not on mirror`);
  return BigInt(a.balance.balance);
};

let estate: string | null = null;
try {
  const create = await new AccountCreateTransaction()
    .setKeyWithoutAlias(TRUSTEE.key.publicKey)
    .setInitialBalance(Hbar.fromTinybars(INITIAL.toString()))
    .setAccountMemo('fiduciary:revert-smoke')
    .execute(TRUSTEE.client);
  estate = (await create.getReceipt(TRUSTEE.client)).accountId!.toString();
  console.log(`estate ${estate} created with 1 HBAR in ${create.transactionId}`);

  const lines = [{ account: TRUSTEE.id, usdcMicro: 0n, tinybar: OVERDRAW }];
  const specs = planInners({ caseId: 'revert-smoke', tag: Date.now().toString(36), lines, topupTinybar: TOPUP });
  const built = await buildCloseBatch({ client: TRUSTEE.client, batchKey: TRUSTEE.key, trustee: TRUSTEE.id, estate, usdcTokenId: USDC_TOKEN_ID, lines, specs });
  console.log(`batch ${built.outerId}: ${specs.map((s) => s.kind).join(' + ')}, ${built.bytes} bytes`);

  const outcome = await executeBatch(TRUSTEE.client, built, mirrorInnerStatuses);
  console.log(`outer ${outcome.status} ${hashscanTx(toMirrorTxId(outcome.outerId)!)}`);
  outcome.inners.forEach((r, i) => console.log(`  inner ${i + 1} ${specs[i]!.kind.padEnd(6)} ${r.txId} ${r.status}`));

  const rows = await getTransaction(toMirrorTxId(outcome.outerId)!);
  const proof = batchRevertProof(rows, [estate]);
  const outerTs = rows.find((r) => r.name === 'ATOMICBATCH')?.consensus_timestamp ?? '0';
  const balance = await mirrorBalance(estate);
  const ok = proof.ok && balance === INITIAL;
  console.log(`mirror: ${proof.ok ? 'no inner leg on the estate' : proof.reason}; estate balance ${balance} tinybar (expected ${INITIAL})`);

  const out = join(import.meta.dir, 'out');
  mkdirSync(out, { recursive: true });
  writeFileSync(
    join(out, 'batch-revert-smoke.json'),
    `${JSON.stringify({ at: new Date().toISOString(), estate, createTx: create.transactionId.toString(), outcome, proof, outerConsensusTs: outerTs, estateBalanceAfter: balance.toString(), pass: ok }, null, 2)}\n`,
  );
  if (!ok) process.exitCode = 1;
  console.log(ok ? 'PASS: forced failure reverted every inner' : 'FAIL: see scripts/out/batch-revert-smoke.json');
} finally {
  if (estate) {
    try {
      const del = await new AccountDeleteTransaction().setAccountId(AccountId.fromString(estate)).setTransferAccountId(AccountId.fromString(TRUSTEE.id)).execute(TRUSTEE.client);
      await del.getReceipt(TRUSTEE.client);
      console.log(`estate ${estate} deleted back to TRUSTEE in ${del.transactionId}`);
    } catch (e) {
      console.error(`cleanup failed, delete ${estate} manually: ${(e as Error).message}`);
    }
  }
  closeOperators();
}
