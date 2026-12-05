// Spec 07 setup step 1: Haiku Desk enrolls in Chapter through the Fiduciary Agent Kit plugin
// (fiduciary_enroll_living_will_tool), imported from ../agent-kit-plugin without publishing.
// Default mode `bytes` (RETURN_BYTES) signs and pays nothing; `autonomous` makes the approvals and pays the fee
// from HAIKU_DESK. Usage: DESK_HOME=instances/desk3 bun --env-file instances/desk3/.env scripts/enroll-via-plugin.ts [bytes|autonomous]
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { env } from '../src/config.ts';
import { admin, deskUp, loadState, OUT, saveState, say } from './lib.ts';

const PLUGIN = join(import.meta.dir, '../../agent-kit-plugin');
// The plugin builds transactions with its own SDK and Agent Kit copies; the client and mode must come from them.
const sdk = (await import(Bun.resolveSync('@hiero-ledger/sdk', PLUGIN))) as typeof import('@hiero-ledger/sdk');
const kit = (await import(Bun.resolveSync('@hashgraph/hedera-agent-kit', PLUGIN))) as { AgentMode: { AUTONOMOUS: string; RETURN_BYTES: string } };
const { createFiduciaryPlugin, fiduciaryPluginToolNames } = await import('../../agent-kit-plugin/src/index.ts');

const mode = process.argv[2] ?? 'bytes';
if (mode !== 'bytes' && mode !== 'autonomous') throw new Error('usage: enroll-via-plugin.ts [bytes|autonomous]');
const state = loadState();
if (state.agentId === undefined) throw new Error('no agentId in demo-state.json: run setup step 1 first');
if (!env.HAIKU_LEDGER_TOPIC_ID) throw new Error('HAIKU_LEDGER_TOPIC_ID unset: start the desk once to create its ledger topic');
const params = {
  agentId: String(state.agentId),
  hbarAllowanceTinybars: typeof state.hbarAllowanceTinybars === 'string' ? state.hbarAllowanceTinybars : (200n * 100_000_000n).toString(),
  ledgerTopicId: env.HAIKU_LEDGER_TOPIC_ID,
};

const client = sdk.Client.forTestnet();
if (mode === 'autonomous') client.setOperator(env.HAIKU_DESK_ACCOUNT_ID, sdk.PrivateKey.fromStringECDSA(env.HAIKU_DESK_PRIVATE_KEY));
try {
  const plugin = createFiduciaryPlugin({ baseUrl: env.FIDUCIARY_URL, trusteeAccountId: env.TRUSTEE_ACCOUNT_ID, consentTopicId: env.CONSENT_TOPIC_ID });
  const tool = plugin.tools({}).find((t) => t.method === fiduciaryPluginToolNames.ENROLL_LIVING_WILL_TOOL)!;
  const context = { mode: mode === 'bytes' ? kit.AgentMode.RETURN_BYTES : kit.AgentMode.AUTONOMOUS, accountId: env.HAIKU_DESK_ACCOUNT_ID };
  say(`${fiduciaryPluginToolNames.ENROLL_LIVING_WILL_TOOL} (${mode}) for ${env.HAIKU_DESK_ACCOUNT_ID}`, params);
  const res = (await tool.execute(client as never, context as never, params)) as { raw: Record<string, unknown>; humanMessage: string };

  // Unsigned bytes are not worth keeping; their descriptions are.
  const txs = (res.raw.transactions ?? []) as { bytes?: string }[];
  const raw: Record<string, unknown> = { ...res.raw, ...(txs.length ? { transactions: txs.map(({ bytes: _b, ...t }) => t) } : {}) };
  writeFileSync(join(OUT, 'enroll-via-plugin.json'), `${JSON.stringify({ at: new Date().toISOString(), mode, raw, humanMessage: res.humanMessage }, null, 2)}\n`);
  say(res.humanMessage);
  if (raw.status === 'ERROR') process.exitCode = 1;

  const feeTx = (raw.payment as { transactionId?: string } | undefined)?.transactionId;
  if (mode === 'autonomous' && typeof raw.enrollmentId === 'string') {
    state.pluginEnrollment = { enrollmentId: raw.enrollmentId, status: raw.enrollmentStatus, feeTx: feeTx ?? null };
    saveState(state);
    if (feeTx && (await deskUp())) say('COST booked', await admin('/admin/cost', { vendor: env.TRUSTEE_ACCOUNT_ID, txId: feeTx, memo: 'Fiduciary Chapter enrollment fee (plugin)' }));
    else if (feeTx) say('Haiku Desk is down: book the enrollment COST later via POST /admin/cost');
  }
} finally {
  client.close();
}
