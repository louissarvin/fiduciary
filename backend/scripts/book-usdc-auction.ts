// Books the operators' USDC legs of the Hedera USDC CCA proof run (scripts/out/cca-hedera-usdc-proof.json), read from the mirror:
// faucet USDC to AUDITOR (EQUITY_IN), AUDITOR's USDC TokenAssociate fee (NETWORK_FEE), AUDITOR's bid and refund (TEST_BUY, refund negative)
// and TRUSTEE's swept proceeds (EQUITY_IN TEST_AUCTION: shares sold to our own side, not customer revenue). Gas: book-cca-gas.ts.
// USDC legs use `<mirror tx id>:usdc` since the same tx's gas already owns the bare id. Idempotent on txId.
// Usage: bun scripts/book-usdc-auction.ts [--apply]   (dry run by default)
import { prisma } from '../src/lib/prisma.ts';
import { AUDITOR, TRUSTEE, closeOperators } from '../src/lib/hedera/operators.ts';
import { MirrorRun } from '../src/modules/audit/mirrorRun.ts';
import { fetchBooks, type Leg } from '../src/modules/audit/books.ts';
import { USDC } from '../src/modules/audit/constants.ts';
import { bookEntry, type EntryCategory, type EntryType } from '../src/modules/books/ledger.ts';
import { equityLegs, faucetFunders } from '../src/modules/books/equity.ts';

const apply = process.argv.includes('--apply');
const proof = await Bun.file(new URL('./out/cca-hedera-usdc-proof.json', import.meta.url)).json();
const auction: string = proof.auction.contractId;
if (!/^0\.0\.\d{1,10}$/.test(auction)) throw new Error('proof file has no auction contract id');

type Plan = { member: string; type: EntryType; category: EntryCategory; asset: 'USDC' | 'HBAR'; amountAtomic: string; counterparty: string; txId: string; note: string };

const abs = (a: string) => (a.startsWith('-') ? a.slice(1) : a);

function plan(member: string, legs: Leg[]): Plan[] {
  const role = member === AUDITOR.id ? 'AUDITOR' : 'TRUSTEE';
  const out: Plan[] = [];
  for (const l of legs) {
    if (l.asset === USDC && l.counterparties.includes(auction)) {
      const usdc = { member, asset: 'USDC' as const, counterparty: auction, txId: `${l.txId}:usdc` };
      if (l.dir === 'OUT') out.push({ ...usdc, type: 'COST', category: 'TEST_BUY', amountAtomic: abs(l.amount), note: `${role} bid in USDC CCA ${auction}` });
      else if (member === AUDITOR.id) out.push({ ...usdc, type: 'COST', category: 'TEST_BUY', amountAtomic: `-${l.amount}`, note: `${role} bid refund from USDC CCA ${auction}` });
      else out.push({ ...usdc, type: 'EQUITY_IN', category: 'TEST_AUCTION', amountAtomic: l.amount, note: `test CCA proceeds swept from ${auction}; bidders HAIKU_OWNER and AUDITOR, not customer revenue` });
    }
    if (member === AUDITOR.id && l.kind === 'FEE' && l.txType === 'TOKENASSOCIATE') {
      out.push({ member, type: 'COST', category: 'NETWORK_FEE', asset: 'HBAR', amountAtomic: abs(l.amount), counterparty: '0.0.802', txId: l.txId, note: 'AUDITOR TokenAssociate (USDC)' });
    }
  }
  for (const e of equityLegs(member, legs, faucetFunders())) {
    if (e.asset === 'USDC') out.push({ member, type: 'EQUITY_IN', category: 'OWNER_FUNDING', asset: 'USDC', amountAtomic: e.amountAtomic, counterparty: e.from, txId: e.txId, note: `testnet USDC faucet to ${role} ${member}` });
  }
  return out;
}

try {
  const run = new MirrorRun();
  const planned: Plan[] = [];
  for (const member of [AUDITOR.id, TRUSTEE.id]) {
    const books = await fetchBooks(run, member);
    // Untied books may be missing transfers; refuse rather than book a partial picture.
    if (!books.tied) throw new Error(`${member} books do not tie to the live balance; retry in a minute`);
    planned.push(...plan(member, books.legs));
  }
  const rows = [];
  for (const p of planned) {
    const existing = await prisma.ledgerEntry.findUnique({ where: { txId: p.txId }, select: { type: true, category: true, amountAtomic: true, hcsSeq: true } });
    const same = existing && existing.type === p.type && existing.category === p.category && existing.amountAtomic === p.amountAtomic;
    const result = existing ? (same ? 'ALREADY_BOOKED' : `TXID_USED_BY_${existing.type}:${existing.category}`) : apply ? 'BOOKED' : 'WOULD_BOOK';
    if (!existing && apply) await bookEntry({ type: p.type, category: p.category, amountAtomic: p.amountAtomic, asset: p.asset, counterparty: p.counterparty, txId: p.txId, note: p.note });
    rows.push({ ...p, result });
  }
  console.log(JSON.stringify({ apply, auction, entries: rows }, null, 1));
} finally {
  await prisma.$disconnect();
  closeOperators();
}
