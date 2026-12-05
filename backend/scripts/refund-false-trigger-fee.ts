// One-off correction: refund the trustee fee taken on case cmxa2frc10000ibgqo4721i2o, a MISSED_HEARTBEATS liquidation of a solvent agent.
import { Hbar, TransferTransaction } from '@hiero-ledger/sdk';
import { prisma } from '../src/lib/prisma.ts';
import { TRUSTEE, closeOperators } from '../src/lib/hedera/operators.ts';
import { toMirrorTxId } from '../src/lib/hedera/ids.ts';
import { bookEntry, publishEntry } from '../src/modules/books/ledger.ts';
import { docket } from '../src/modules/chapter/docket.ts';

const CASE_ID = 'cmxa2frc10000ibgqo4721i2o';
const OWNER = '0.0.10349727';
const FEE_TINYBAR = 645_938_462n;

const k = await prisma.case.findUnique({ where: { id: CASE_ID }, include: { payouts: true } });
const fee = k?.payouts.find((p) => p.role === 'FEE');
if (!k || k.status !== 'CLOSED' || fee?.tinybar !== FEE_TINYBAR.toString()) throw new Error('case or fee does not match the expected correction');
if (await prisma.ledgerEntry.findFirst({ where: { note: { contains: `refund:${CASE_ID}` } } })) throw new Error('already refunded');

try {
  const resp = await new TransferTransaction()
    .addHbarTransfer(TRUSTEE.id, Hbar.fromTinybars((-FEE_TINYBAR).toString()))
    .addHbarTransfer(OWNER, Hbar.fromTinybars(FEE_TINYBAR.toString()))
    .setTransactionMemo(`fiduciary:fee-refund:${CASE_ID}`)
    .execute(TRUSTEE.client);
  const rc = await resp.getReceipt(TRUSTEE.client);
  const txId = toMirrorTxId(resp.transactionId.toString())!;
  console.log('refund', rc.status.toString(), txId);
  const e = await bookEntry({ type: 'REVENUE', category: 'TRUSTEE_FEE', amountAtomic: (-FEE_TINYBAR).toString(), asset: 'HBAR', counterparty: OWNER, txId, note: `refund:${CASE_ID} trustee fee returned: solvent agent liquidated on missed heartbeats` });
  await publishEntry(e.id);
  const d = await docket(CASE_ID, 'NOTE', { note: 'FEE_REFUNDED', reason: 'Solvent agent liquidated after missed heartbeats only; trustee fee returned to the owner. Rule changed to notice and grace before turnover.', refundTxId: txId, tinybar: FEE_TINYBAR.toString(), owner: OWNER });
  console.log('booked', e.id, 'docketed', JSON.stringify(d).slice(0, 120));
} finally {
  await closeOperators();
  await prisma.$disconnect();
}
