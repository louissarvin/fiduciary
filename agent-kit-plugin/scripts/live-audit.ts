// One real paid audit through the plugin, dispatched the way a toolkit does (ToolDiscovery + HederaAgentAPI.run).
// Usage: bun scripts/live-audit.ts <accountToAudit> [ledgerTopicId] [baseUrl]
// Payer id and key come from <PAYER_ENV>_ACCOUNT_ID / <PAYER_ENV>_PRIVATE_KEY (PAYER_ENV defaults to HAIKU_OWNER); the key is never printed.
import { Client, PrivateKey } from '@hiero-ledger/sdk';
import { AgentMode, HederaAgentAPI, ToolDiscovery } from '@hashgraph/hedera-agent-kit';
import { createFiduciaryPlugin, fiduciaryPluginToolNames } from '../src/index.ts';

const [target, ledgerTopicId, base = 'http://localhost:3700'] = process.argv.slice(2);
if (!target) throw new Error('usage: live-audit.ts <accountToAudit> [ledgerTopicId] [baseUrl]');
const role = process.env.PAYER_ENV ?? 'HAIKU_OWNER';
const id = process.env[`${role}_ACCOUNT_ID`];
const rawKey = process.env[`${role}_PRIVATE_KEY`];
if (!id || !rawKey) throw new Error(`${role}_ACCOUNT_ID and ${role}_PRIVATE_KEY must be set`);

const client = Client.forTestnet().setOperator(id, PrivateKey.fromStringECDSA(rawKey));
try {
  const context = { mode: AgentMode.AUTONOMOUS, accountId: id };
  const api = new HederaAgentAPI(client, context, new ToolDiscovery([createFiduciaryPlugin({ baseUrl: base })]).getAllTools(context));
  const started = Date.now();
  const out = await api.run(fiduciaryPluginToolNames.REQUEST_AUDIT_TOOL, { accountId: target, ...(ledgerTopicId && { ledgerTopicId }) });
  console.log(JSON.stringify({ payer: id, elapsedMs: Date.now() - started, result: JSON.parse(out) }, null, 1));
} finally {
  client.close();
}
