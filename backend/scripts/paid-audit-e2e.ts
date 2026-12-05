// Real paid audit, end to end: minimal app (x402 + audit routes + audit worker), HAIKU_DESK pays POST /audit in HBAR,
// then waits for the audit to finish and checks the OPINIONS message on the mirror.
// Usage: bun scripts/paid-audit-e2e.ts [accountToAudit] [--agent <id>] [--topic 0.0.x] [--endpoint https://...]
import Fastify from 'fastify';
import { serializerCompiler, validatorCompiler, type ZodTypeProvider } from 'fastify-type-provider-zod';
import { PrivateKey } from '@hiero-ledger/sdk';
import { x402Client } from '@x402/core/client';
import { decodePaymentResponseHeader } from '@x402/core/http';
import { wrapFetchWithPayment } from '@x402/fetch';
import { createClientHederaSigner } from '@x402/hedera';
import { ExactHederaScheme } from '@x402/hedera/exact/client';
import { env, NETWORK } from '../src/config/main-config.ts';
import { errorHandler } from '../src/utils/errorHandler.ts';
import { registerPaidRoutes } from '../src/lib/x402/server.ts';
import { prisma } from '../src/lib/prisma.ts';
import { AUDITOR, closeOperators } from '../src/lib/hedera/operators.ts';
import { mirror, type TopicMessage } from '../src/lib/hedera/mirror.ts';
import { auditRoutes } from '../src/modules/audit/routes.ts';
import { hederaPublic } from '../src/lib/evm/clients.ts';
import { reputationAbi } from '../src/lib/evm/erc8004.ts';
import { ERC8004_REPUTATION } from '../src/config/main-config.ts';
import { startAuditWorkers } from '../src/modules/audit/worker.ts';

const PORT = 3791;
const MAX_TINYBAR = 3_000_000_000n; // 30 HBAR ceiling for a $1 audit
const args = process.argv.slice(2);
const flag = (n: string) => {
  const i = args.indexOf(`--${n}`);
  return i >= 0 ? args[i + 1] : undefined;
};
const deskId = process.env.HAIKU_DESK_ACCOUNT_ID;
const deskKey = process.env.HAIKU_DESK_PRIVATE_KEY;
if (!deskId || !deskKey) throw new Error('HAIKU_DESK_ACCOUNT_ID and HAIKU_DESK_PRIVATE_KEY must be set');
const target = args[0] && !args[0].startsWith('--') ? args[0] : deskId;

const app = Fastify({ logger: { level: 'info' } }).withTypeProvider<ZodTypeProvider>();
app.setValidatorCompiler(validatorCompiler);
app.setSerializerCompiler(serializerCompiler);
app.setErrorHandler(errorHandler);
registerPaidRoutes(app);
await app.register(auditRoutes);
const tasks = startAuditWorkers(app.log);
await app.listen({ host: '127.0.0.1', port: PORT });
const base = `http://127.0.0.1:${PORT}`;

try {
  // Buyer: payee lock on AUDITOR, HBAR only, capped.
  const client = new x402Client()
    .register(NETWORK, new ExactHederaScheme(createClientHederaSigner(deskId, PrivateKey.fromStringECDSA(deskKey))))
    .setSpendControls({ maxAmountPerPayment: '$1', allowedAssets: [{ network: NETWORK, asset: '0.0.0', maxAmountPerPayment: MAX_TINYBAR.toString() }] })
    .registerPolicy((_v, reqs) => reqs.filter((r) => r.payTo === AUDITOR.id && r.asset === '0.0.0' && BigInt(r.amount) <= MAX_TINYBAR));
  const pay = wrapFetchWithPayment(fetch, client);

  const body = { accountId: target, agentId: flag('agent'), ledgerTopicId: flag('topic'), endpointUrl: flag('endpoint') };
  const res = await pay(`${base}/audit`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
  const settleHeader = res.headers.get('payment-response');
  const settle = settleHeader ? decodePaymentResponseHeader(settleHeader) : null;
  const json = (await res.json()) as { data: { auditId: string } | null; error: unknown };
  console.log(JSON.stringify({ step: 'paid', http: res.status, settle, response: json }));
  if (!json.data) throw new Error('audit not accepted');
  const id = json.data.auditId;

  let view: Record<string, unknown> | null = null;
  for (let i = 0; i < 90; i++) {
    await Bun.sleep(2_000);
    const r = (await (await fetch(`${base}/audit/${id}`)).json()) as { data: Record<string, unknown> };
    view = r.data;
    if (['done', 'untied', 'failed'].includes(String(view.status))) break;
  }
  console.log(JSON.stringify({ step: 'audit', view }, null, 1));

  const seq = view?.opinionSeq as number | null;
  if (seq && env.HCS_OPINIONS_TOPIC_ID) {
    let m: TopicMessage | null = null;
    for (let i = 0; i < 10 && !m; i++) {
      m = await mirror<TopicMessage>(`/api/v1/topics/${env.HCS_OPINIONS_TOPIC_ID}/messages/${seq}`);
      if (!m) await Bun.sleep(2_000);
    }
    const text = m ? Buffer.from(m.message, 'base64').toString('utf8') : null;
    console.log(JSON.stringify({ step: 'mirror', topic: env.HCS_OPINIONS_TOPIC_ID, seq, consensus: m?.consensus_timestamp, payer: m?.payer_account_id, bytes: text?.length, message: text && JSON.parse(text) }));
  }
  const agent = flag('agent');
  if (agent) {
    const [count, value, decimals] = await hederaPublic.readContract({ address: ERC8004_REPUTATION, abi: reputationAbi, functionName: 'getSummary', args: [BigInt(agent), [AUDITOR.evm], 'audit', ''] });
    console.log(JSON.stringify({ step: 'reputation', agentId: agent, client: AUDITOR.evm, count: count.toString(), summaryValue: value.toString(), decimals }));
  }
  const pnl = await prisma.ledgerEntry.findMany({ where: { note: { contains: id } }, select: { type: true, category: true, amountAtomic: true, asset: true, txId: true, hcsSeq: true } });
  console.log(JSON.stringify({ step: 'books', entries: pnl }));
} finally {
  await Promise.all(tasks.map((t) => t.destroy()));
  await app.close();
  await prisma.$disconnect();
  closeOperators();
}
