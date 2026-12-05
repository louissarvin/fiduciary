// Books EQUITY_IN for owner funding of AUDITOR and TRUSTEE from mirror-verified transfers. Idempotent on txId.
// Usage: bun scripts/book-equity.ts [--owner 0.0.x]... [--apply]   (dry run without --apply)
import { parseArgs } from 'node:util';
import { prisma } from '../src/lib/prisma.ts';
import { AUDITOR, TRUSTEE, closeOperators } from '../src/lib/hedera/operators.ts';
import { MirrorRun } from '../src/modules/audit/mirrorRun.ts';
import { fetchBooks } from '../src/modules/audit/books.ts';
import { bookEntry } from '../src/modules/books/ledger.ts';
import { equityLegs, faucetFunders, type EquityIn } from '../src/modules/books/equity.ts';

const { values } = parseArgs({ options: { owner: { type: 'string', multiple: true, default: [] }, apply: { type: 'boolean', default: false } } });
const owners = values.owner.map((o) => o.trim());
if (owners.some((o) => !/^0\.0\.\d{1,10}$/.test(o))) throw new Error('--owner must be a 0.0.x account id');
if (owners.some((o) => o === AUDITOR.id || o === TRUSTEE.id)) throw new Error('an operator cannot be its own owner');
const funders = new Set([...faucetFunders(), ...owners]);

try {
  const run = new MirrorRun();
  const found: EquityIn[] = [];
  for (const member of [AUDITOR.id, TRUSTEE.id]) {
    const books = await fetchBooks(run, member);
    // Untied books may be missing transfers; refuse rather than book a partial picture.
    if (!books.tied) throw new Error(`${member} books do not tie to the live balance; retry in a minute`);
    found.push(...equityLegs(member, books.legs, funders));
  }
  const seen = new Set<string>();
  const out = [];
  for (const e of found) {
    // LedgerEntry.txId is unique: one tx funding both operators would need a manual entry.
    if (seen.has(e.txId)) {
      out.push({ ...e, result: 'SKIPPED_SHARED_TX' });
      continue;
    }
    seen.add(e.txId);
    const existing = await prisma.ledgerEntry.findUnique({ where: { txId: e.txId }, select: { type: true, hcsSeq: true } });
    if (existing) {
      out.push({ ...e, result: existing.type === 'EQUITY_IN' ? 'ALREADY_BOOKED' : `TXID_USED_BY_${existing.type}`, hcsSeq: existing.hcsSeq });
      continue;
    }
    if (!values.apply) {
      out.push({ ...e, result: 'WOULD_BOOK' });
      continue;
    }
    const row = await bookEntry({
      type: 'EQUITY_IN', category: 'OWNER_FUNDING', amountAtomic: e.amountAtomic, asset: e.asset, counterparty: e.from, txId: e.txId,
      note: `owner funding of ${e.member === AUDITOR.id ? 'AUDITOR' : 'TRUSTEE'} ${e.member}`,
    });
    const after = await prisma.ledgerEntry.findUnique({ where: { id: row.id }, select: { hcsSeq: true } });
    out.push({ ...e, result: 'BOOKED', usdMicro: row.usdMicro, hcsSeq: after?.hcsSeq ?? null });
  }
  console.log(JSON.stringify({ apply: values.apply, funders: [...funders], entries: out }, null, 1));
} finally {
  await prisma.$disconnect();
  closeOperators();
}
