// Runs the audit engine once against live testnet without publishing.
// Usage: bun scripts/audit-once.ts <accountId> [--topic 0.0.x] [--endpoint https://...] [--full]
import { auditAccount } from '../src/modules/audit/pipeline.ts';
import { prisma } from '../src/lib/prisma.ts';
import { closeOperators } from '../src/lib/hedera/operators.ts';

const args = process.argv.slice(2);
const flag = (n: string) => {
  const i = args.indexOf(`--${n}`);
  return i >= 0 ? args[i + 1] : undefined;
};
const account = args[0];
if (!account || !/^0\.0\.\d+$/.test(account)) {
  process.stderr.write('usage: bun scripts/audit-once.ts <accountId> [--topic 0.0.x] [--endpoint https://...] [--full]\n');
  process.exit(2);
}

try {
  const r = await auditAccount({ account, ledgerTopicId: flag('topic'), endpointUrl: flag('endpoint') });
  const kinds: Record<string, number> = {};
  for (const l of r.books.legs) kinds[l.kind] = (kinds[l.kind] ?? 0) + 1;
  const summary = {
    account,
    status: r.status,
    opinion: r.opinion,
    basis: r.basis,
    figures: r.figures,
    tieOut: r.books.tieOut,
    window: r.books.window,
    rate: r.books.rate,
    legs: r.books.legs.length,
    kinds,
    payers: r.patterns?.payers.map((p) => ({ account: p.account, payments: p.payments, usdMicro: p.usdMicro, relatedness: p.relatedness, class: p.class, evidence: p.evidence.map((e) => `${e.kind}:${e.weight} ${e.detail}`) })),
    related: r.patterns?.related,
    findings: r.findings.map((f) => `${f.code}${f.score !== null ? `=${f.score}` : ''}`),
    reconciliation: r.reconciliation && { entries: r.reconciliation.entries, counts: r.reconciliation.counts, coverage: r.reconciliation.salesCoverage, overstatement: r.reconciliation.overstatement, llm: r.reconciliation.llm },
    testBuy: r.testBuy,
    hashes: r.hashes,
    run: r.run,
  };
  console.log(JSON.stringify(args.includes('--full') ? r : summary, (_k, v) => (typeof v === 'bigint' ? v.toString() : v), 1));
} finally {
  await prisma.$disconnect();
  closeOperators();
}
