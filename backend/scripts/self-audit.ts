// Self-audit on demand: audits AUDITOR and TRUSTEE against the LEDGER topic and publishes each opinion to OPINIONS.
// Usage: bun scripts/self-audit.ts
import { prisma } from '../src/lib/prisma.ts';
import { closeOperators } from '../src/lib/hedera/operators.ts';
import { latestSelfAudit, runSelfAudit } from '../src/modules/books/selfAudit.ts';

const log = {
  info: (o: object, msg: string) => process.stderr.write(`${JSON.stringify({ level: 'info', msg, ...o })}\n`),
  warn: (o: object, msg: string) => process.stderr.write(`${JSON.stringify({ level: 'warn', msg, ...o })}\n`),
  error: (o: object, msg: string) => process.stderr.write(`${JSON.stringify({ level: 'error', msg, ...o, err: String((o as { err?: unknown }).err ?? '') })}\n`),
};

try {
  const runs = await runSelfAudit(log);
  console.log(JSON.stringify({ runs, pinned: await latestSelfAudit() }, null, 1));
} finally {
  await prisma.$disconnect();
  closeOperators();
}
