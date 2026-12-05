// RETURN_BYTES dry run of the enroll tool against the real mirror and Fiduciary: builds unsigned bytes, signs and pays nothing.
// Usage: bun scripts/dry-run-enroll.ts <agentAccount> <agentId> <ledgerTopicId> [hbar] [baseUrl]
import { Client, Transaction } from '@hiero-ledger/sdk';
import { AgentMode } from '@hashgraph/hedera-agent-kit';
import { createFiduciaryPlugin, fiduciaryPluginToolNames } from '../src/index.ts';

const [account, agentId, ledgerTopicId, hbar = '200', base = 'http://localhost:3700'] = process.argv.slice(2);
if (!account || !agentId || !ledgerTopicId) throw new Error('usage: dry-run-enroll.ts <account> <agentId> <ledgerTopicId> [hbar]');

const client = Client.forTestnet(); // no operator: RETURN_BYTES never signs
try {
  const tool = createFiduciaryPlugin({ baseUrl: base }).tools({}).find((t) => t.method === fiduciaryPluginToolNames.ENROLL_LIVING_WILL_TOOL)!;
  const res = await tool.execute(client, { mode: AgentMode.RETURN_BYTES, accountId: account }, {
    agentId,
    hbarAllowanceTinybars: (BigInt(hbar) * 100_000_000n).toString(),
    ledgerTopicId,
  });
  const txs = (res.raw.transactions ?? []) as { kind: string; type: string; bytes: string }[];
  const decoded = txs.map((t) => {
    const tx = Transaction.fromBytes(Buffer.from(t.bytes, 'base64'));
    const sigs = [...tx.getSignatures().values()].flatMap((m) => [...m.values()]).reduce((n, m) => n + m.size, 0);
    return { kind: t.kind, type: t.type, base64Length: t.bytes.length, signatures: sigs, memo: tx.transactionMemo };
  });
  console.log(JSON.stringify({ raw: { ...res.raw, transactions: txs.map(({ bytes: _b, ...t }) => t) }, humanMessage: res.humanMessage, decoded }, null, 1));
} finally {
  client.close();
}
