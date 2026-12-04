import { AccountCreateTransaction, Hbar, TransactionId, TransferTransaction } from '@hiero-ledger/sdk';
import { USDC_TOKEN_ID } from '../../config/main-config.ts';
import { TRUSTEE } from '../../lib/hedera/operators.ts';
import { getTransaction } from '../../lib/hedera/mirror.ts';
import { toMirrorTxId } from '../../lib/hedera/ids.ts';
import { ESTATE_INITIAL_TINYBAR } from './policy.ts';

// Tx ids are generated before submit and persisted, so a crash mid-flight is resolved from the mirror.
const freezeAsTrustee = <T extends AccountCreateTransaction | TransferTransaction>(tx: T) => {
  tx.setTransactionId(TransactionId.generate(TRUSTEE.id)).freezeWith(TRUSTEE.client);
  return { tx, txId: toMirrorTxId(tx.transactionId!.toString())! };
};

/**
 * ESTATE-{case}: TRUSTEE's key without alias (the alias already belongs to TRUSTEE), unlimited auto-association.
 * Receiver signature required: only TRUSTEE-signed transfers (turnover, proceeds top-up) can credit it, so dust cannot grief the waterfall.
 */
export function buildEstateCreate(caseId: string, initialTinybar = ESTATE_INITIAL_TINYBAR) {
  return freezeAsTrustee(
    new AccountCreateTransaction()
      .setKeyWithoutAlias(TRUSTEE.key.publicKey)
      .setReceiverSignatureRequired(true)
      .setInitialBalance(Hbar.fromTinybars(initialTinybar.toString()))
      .setMaxAutomaticTokenAssociations(-1)
      .setAccountMemo(`fiduciary:estate:${caseId}`.slice(0, 100)),
  );
}

export async function submitEstateCreate(tx: AccountCreateTransaction) {
  const rc = await (await tx.execute(TRUSTEE.client)).getReceipt(TRUSTEE.client);
  return rc.accountId!.toString();
}

/** Approved pull of the agent's funds into the estate; TRUSTEE must be the payer for the allowance to apply. */
export function buildTurnover(p: { caseId: string; agent: string; estate: string; tinybar: bigint; usdcAtomic: bigint }) {
  if (p.tinybar <= 0n && p.usdcAtomic <= 0n) throw new Error('turnover with nothing to pull');
  const tx = new TransferTransaction().setTransactionMemo(`chapter:turnover:${p.caseId}`.slice(0, 100));
  if (p.tinybar > 0n) {
    tx.addApprovedHbarTransfer(p.agent, Hbar.fromTinybars((-p.tinybar).toString()));
    tx.addHbarTransfer(p.estate, Hbar.fromTinybars(p.tinybar.toString()));
  }
  if (p.usdcAtomic > 0n) {
    tx.addApprovedTokenTransfer(USDC_TOKEN_ID, p.agent, -p.usdcAtomic);
    tx.addTokenTransfer(USDC_TOKEN_ID, p.estate, p.usdcAtomic);
  }
  return freezeAsTrustee(tx);
}

/** Throws ReceiptStatusError on any non-SUCCESS status. */
export async function submitTransfer(tx: TransferTransaction) {
  const rc = await (await tx.execute(TRUSTEE.client)).getReceipt(TRUSTEE.client);
  return rc.status.toString();
}

export type Landed = { state: 'SUCCESS'; entityId: string | null } | { state: 'FAILED'; result: string } | { state: 'UNKNOWN' };

/** Outcome of a previously generated tx id, from the mirror. */
export async function landed(mirrorTxId: string): Promise<Landed> {
  const rows = await getTransaction(mirrorTxId);
  const main = rows.find((r) => r.transaction_id === mirrorTxId && !r.parent_consensus_timestamp) ?? rows[0];
  if (!main) return { state: 'UNKNOWN' };
  return main.result === 'SUCCESS' ? { state: 'SUCCESS', entityId: main.entity_id } : { state: 'FAILED', result: main.result };
}

/** Valid start of a mirror tx id, in unix seconds. */
export const validStartSec = (mirrorTxId: string) => Number(mirrorTxId.split('-')[1]);
