// Regenerates the reply log in docs/VALIDATION.md from stored validation replies (AuditFeedback).
// Usage: bun scripts/validation-log.ts [--stdout]
import { fileURLToPath } from 'node:url';
import { prisma, Prisma } from '../src/lib/prisma.ts';
import { closeOperators } from '../src/lib/hedera/operators.ts';
import { demoAccounts } from '../src/modules/books/audits.ts';
import { auditSource } from '../src/modules/audit/constants.ts';

const DOC = fileURLToPath(new URL('../../docs/VALIDATION.md', import.meta.url));
const START = '<!-- validation-log:start -->';
const END = '<!-- validation-log:end -->';
const MAX_ROWS = 500;

// Notes are untrusted text: neutralize table, HTML and link syntax before they reach markdown.
const cell = (s: string | null) =>
  (s ?? '').replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/[|\\`*_[\]<>]/g, (c) => `&#${c.charCodeAt(0)};`).slice(0, 280) || ' ';

try {
  let rows;
  try {
    rows = await prisma.auditFeedback.findMany({
      orderBy: { createdAt: 'desc' },
      take: MAX_ROWS,
      include: { audit: { select: { account: true, payer: true, opinion: true, feeTxId: true } } },
    });
  } catch (e) {
    if (e instanceof Prisma.PrismaClientKnownRequestError && e.code === 'P2021') {
      console.error('AuditFeedback table missing: run `bun run db:deploy` first');
      process.exit(1);
    }
    throw e;
  }
  const demo = await demoAccounts();
  const relation = (a: { account: string; payer: string; feeTxId: string }) =>
    auditSource(a.feeTxId) === 'SELF' ? 'self' : demo.has(a.account) || demo.has(a.payer) ? 'demo' : 'external';

  const ext = rows.filter((r) => relation(r.audit) === 'external');
  const avg = (xs: number[]) => (xs.length ? (xs.reduce((a, b) => a + b, 0) / xs.length).toFixed(2) : 'n/a');
  const summary = [
    `Generated ${new Date().toISOString()} from ${rows.length} stored replies (newest first, max ${MAX_ROWS}).`,
    '',
    '| Scope | Replies | Avg useful (1-5) | Would pay again |',
    '|---|---|---|---|',
    ...(['external', 'all'] as const).map((scope) => {
      const rs = scope === 'all' ? rows : ext;
      return `| ${scope} | ${rs.length} | ${avg(rs.map((r) => r.useful))} | ${rs.filter((r) => r.wouldPay).length} of ${rs.length} |`;
    }),
    '',
    '| Date (UTC) | Audit | Account | Opinion | Relation | Useful | Would pay | Note |',
    '|---|---|---|---|---|---|---|---|',
    ...rows.map(
      (r) =>
        `| ${r.updatedAt.toISOString().slice(0, 16).replace('T', ' ')} | ${r.auditId} | ${r.audit.account} | ${r.audit.opinion ?? 'none'} | ${relation(r.audit)} | ${r.useful} | ${r.wouldPay ? 'yes' : 'no'} | ${cell(r.note)} |`,
    ),
  ].join('\n');

  if (process.argv.includes('--stdout')) console.log(summary);
  else {
    const doc = await Bun.file(DOC).text();
    const i = doc.indexOf(START);
    const j = doc.indexOf(END);
    if (i < 0 || j < i) throw new Error(`markers ${START} / ${END} not found in ${DOC}`);
    await Bun.write(DOC, `${doc.slice(0, i + START.length)}\n${summary}\n${doc.slice(j)}`);
    console.log(`wrote ${rows.length} replies to ${DOC}`);
  }
} finally {
  await prisma.$disconnect();
  closeOperators();
}
