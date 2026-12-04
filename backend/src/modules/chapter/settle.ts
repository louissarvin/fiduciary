import { prisma } from '../../lib/prisma.ts';
import { onSettled, onSettleFailed, type RefType } from '../../lib/x402/server.ts';
import { toMirrorTxId } from '../../lib/hedera/ids.ts';
import { auditTrail } from '../../lib/hedera/auditTrail.ts';
import { bookEntry, type EntryCategory } from '../books/ledger.ts';
import { docketClaim } from './cases.ts';

/** Books the settled fee as revenue; asset and amount come from the recorded payment. */
export async function bookFee(ref: RefType, refId: string, settledTxId: string, category: EntryCategory, note?: string) {
  const p = await prisma.payment.findFirst({ where: { refType: ref, refId, status: 'SETTLED' } });
  if (!p) return;
  await bookEntry({
    type: 'REVENUE',
    category,
    amountAtomic: p.amount,
    asset: p.asset === '0.0.0' ? 'HBAR' : 'USDC',
    counterparty: p.payer,
    txId: toMirrorTxId(settledTxId) ?? settledTxId,
    note,
  });
}

// Grace starts at activation: a re-enrollment must not inherit an old createdAt.
onSettled('ENROLLMENT', async (id, txId) => {
  await prisma.enrollment.updateMany({
    where: { id, status: 'PENDING_PAYMENT' },
    data: { status: 'ACTIVE', lastHeartbeatTs: `${Math.floor(Date.now() / 1000)}.000000000`, lastRunwayHours: null, revokedAt: null, noticeAt: null },
  });
  await bookFee('ENROLLMENT', id, txId, 'ENROLLMENT');
});
onSettleFailed('ENROLLMENT', async (id) => {
  await prisma.enrollment.updateMany({ where: { id, status: 'PENDING_PAYMENT' }, data: { status: 'PAYMENT_FAILED' } });
});

onSettled('CLAIM', async (id, txId) => {
  const c = await prisma.claim.findUnique({ where: { id }, include: { case: { select: { status: true } } } });
  if (!c || c.status !== 'PENDING_PAYMENT') return;
  const late = c.case.status !== 'CLAIMS';
  await prisma.claim.updateMany({ where: { id, status: 'PENDING_PAYMENT' }, data: { status: late ? 'LATE' : 'FILED' } });
  await bookFee('CLAIM', id, txId, 'CLAIM');
  if (late) return;
  // The claimant's own filing replaces the provisional claim built from the ledger.
  await prisma.claim.updateMany({ where: { caseId: c.caseId, claimant: c.claimant, source: 'PRELOAD', status: 'FILED' }, data: { status: 'SUPERSEDED' } });
  // HCS hiccups must not fail the settle hook; the docket worker posts undocketed claims.
  await docketClaim({ ...c, status: 'FILED' }).catch((err: unknown) => auditTrail.log.warn({ err: String(err).slice(0, 300), claimId: id }, 'claim docket failed; docket worker retries'));
});
onSettleFailed('CLAIM', async (id) => {
  await prisma.claim.updateMany({ where: { id, status: 'PENDING_PAYMENT' }, data: { status: 'PAYMENT_FAILED' } });
});
