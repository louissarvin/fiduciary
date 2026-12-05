import { afterEach, describe, expect, test } from 'bun:test';
import {
  AccountAllowanceApproveTransaction,
  Client,
  ContractExecuteTransaction,
  PrivateKey,
  TopicMessageSubmitTransaction,
  Transaction,
} from '@hiero-ledger/sdk';
import { AgentMode } from '@hashgraph/hedera-agent-kit';
import { FIDUCIARY_TESTNET, IDENTITY_REGISTRY } from '../src/config.ts';
import { createFiduciaryPlugin, fiduciaryPluginToolNames, type FiduciaryPluginOptions } from '../src/index.ts';
import { encodeApprove } from '../src/mirror.ts';
import { AGENT, envelope, failure, fakeWorld, HBAR, identityMirror, makeClient, offer, recordingStrategy } from './fakes.ts';

const TRUSTEE = FIDUCIARY_TESTNET.trusteeAccountId;
const CONSENT_TOPIC = FIDUCIARY_TESTNET.consentTopicId;
const OWNER = '0.0.7007';
const LEDGER = '0.0.11726971';
const QUARTER_TINYBAR = '520833334';
const params = { agentId: '242', hbarAllowanceTinybars: '20000000000', usdcAllowanceAtomic: '0', ledgerTopicId: LEDGER };

let stop: (() => void) | undefined;
afterEach(() => stop?.());

function enrollWorld(s: { ownerIsAgent: boolean; approvedToTrustee?: boolean; walletIsAgent?: boolean; ownerConsent?: boolean; enrolled?: boolean; payTo?: string; quarterTinybar?: string; quarterUsdc?: string }, options: FiduciaryPluginOptions = {}) {
  const agent = makeClient();
  const trusteeKey = PrivateKey.generateECDSA();
  const ownerKey = PrivateKey.generateECDSA();
  const trusteeEvm = `0x${trusteeKey.publicKey.toEvmAddress()}`;
  const ownerEvm = s.ownerIsAgent ? agent.evm : `0x${ownerKey.publicKey.toEvmAddress()}`;
  const mirror = identityMirror({
    accounts: { agent: { account: AGENT, key: agent.key }, trustee: { account: TRUSTEE, key: trusteeKey }, owner: { account: OWNER, key: ownerKey } },
    owner: ownerEvm,
    approved: s.approvedToTrustee ? trusteeEvm : undefined,
    wallet: s.walletIsAgent ? agent.evm : undefined,
    consents: s.ownerConsent ? [{ payer: OWNER, body: { t: 'CONSENT', decision: 'ENROLL', agent: AGENT, agentId: '242', approve: true } }] : [],
  });
  const w = fakeWorld({
    payerKey: agent.key,
    accepts: { '/chapter/enroll': [offer({ amount: s.quarterUsdc ?? '250000', payTo: s.payTo ?? TRUSTEE }), offer({ amount: s.quarterTinybar ?? QUARTER_TINYBAR, asset: HBAR, payTo: s.payTo ?? TRUSTEE })] },
    mirror,
    routes: (req, url) => {
      if (url.pathname === `/chapter/enrollments/${AGENT}`) return s.enrolled ? envelope({ id: 'enr0', status: 'ACTIVE' }) : failure(404, 'NOT_FOUND', 'Enrollment not found');
      if (req.method === 'POST' && url.pathname === '/chapter/enroll') return envelope({ enrollmentId: 'enr1', status: 'PENDING_PAYMENT', heartbeatTopicId: '0.0.11716548', heartbeatEverySec: 600 });
      return null;
    },
  });
  stop = w.stop;
  const tool = createFiduciaryPlugin({ baseUrl: w.base, mirrorUrl: w.mirrorUrl, ...options }).tools({}).find((t) => t.method === fiduciaryPluginToolNames.ENROLL_LIVING_WILL_TOOL)!;
  return { w, tool, agent, trusteeEvm };
}

const decode = (b64: string) => Transaction.fromBytes(Buffer.from(b64, 'base64'));

describe('fiduciary_enroll_living_will_tool', () => {
  test('RETURN_BYTES returns unsigned allowance, identity approval and consent, and pays nothing', async () => {
    const { w, tool, trusteeEvm } = enrollWorld({ ownerIsAgent: true });
    const client = Client.forTestnet({ scheduleNetworkUpdate: false }); // no operator needed
    const res = await tool.execute(client, { mode: AgentMode.RETURN_BYTES, accountId: AGENT }, params);
    client.close();

    expect(res.raw.status).toBe('SUCCESS');
    expect(res.raw.transactions.map((t: { kind: string }) => t.kind)).toEqual(['ALLOWANCE', 'IDENTITY_APPROVAL', 'OWNER_CONSENT']);
    for (const t of res.raw.transactions) expect(t.payerAccountId).toBe(AGENT);

    const allowance = decode(res.raw.transactions[0].bytes) as AccountAllowanceApproveTransaction;
    expect(allowance).toBeInstanceOf(AccountAllowanceApproveTransaction);
    expect(allowance.hbarApprovals).toHaveLength(1);
    expect(allowance.hbarApprovals[0]!.ownerAccountId!.toString()).toBe(AGENT);
    expect(allowance.hbarApprovals[0]!.spenderAccountId!.toString()).toBe(TRUSTEE);
    expect(allowance.hbarApprovals[0]!.amount!.toTinybars().toString()).toBe('20000000000');
    expect(allowance.tokenApprovals).toHaveLength(0);
    // node -> transaction id -> public key -> signature: nothing signed for any node
    const sigs = [...allowance.getSignatures().values()].flatMap((byTx) => [...byTx.values()]).reduce((n, byKey) => n + byKey.size, 0);
    expect(sigs).toBe(0);

    const nft = decode(res.raw.transactions[1].bytes) as ContractExecuteTransaction;
    expect(nft.contractId!.toString()).toBe(IDENTITY_REGISTRY.id);
    expect(`0x${Buffer.from(nft.functionParameters!).toString('hex')}`).toBe(encodeApprove(trusteeEvm, 242n));

    const consent = decode(res.raw.transactions[2].bytes) as TopicMessageSubmitTransaction;
    expect(consent.topicId!.toString()).toBe(CONSENT_TOPIC);
    expect(JSON.parse(Buffer.from(consent.message!).toString('utf8'))).toEqual({ t: 'CONSENT', decision: 'ENROLL', agent: AGENT, agentId: '242', approve: true });

    expect(w.paid).toHaveLength(0);
    expect(w.seen.some((s) => s.startsWith('POST /chapter/enroll'))).toBe(false);
    expect(() => JSON.stringify(res)).not.toThrow();
  });

  test('approves, consents and pays the pinned trustee when the agent owns its identity', async () => {
    const { w, tool, agent } = enrollWorld({ ownerIsAgent: true }, { maxAllowance: { hbarTinybars: '20000000000', usdcAtomic: '5000000' } });
    const rec = recordingStrategy();
    const res = await tool.execute(agent.client, { mode: AgentMode.CUSTOM_EXECUTE_TX, accountId: AGENT, transactionStrategy: rec.strategy }, { ...params, usdcAllowanceAtomic: '5000000' });

    expect(res.raw.status).toBe('SUCCESS');
    expect(rec.txs).toHaveLength(3);
    expect(rec.txs[0]).toBeInstanceOf(AccountAllowanceApproveTransaction);
    expect(rec.txs[1]).toBeInstanceOf(ContractExecuteTransaction);
    expect(rec.txs[2]).toBeInstanceOf(TopicMessageSubmitTransaction);
    const allowance = rec.txs[0] as AccountAllowanceApproveTransaction;
    expect(allowance.tokenApprovals[0]!.amount!.toString()).toBe('5000000');
    expect(allowance.tokenApprovals[0]!.spenderAccountId!.toString()).toBe(TRUSTEE);

    expect(w.paid).toHaveLength(1);
    const p = w.paid[0]!;
    expect(p.verified).toBe(true);
    expect(p.requirements).toMatchObject({ payTo: TRUSTEE, asset: HBAR, amount: QUARTER_TINYBAR });
    expect(p.body).toEqual({ accountId: AGENT, agentId: '242', hbarAllowanceTinybars: '20000000000', usdcAllowanceAtomic: '5000000', ledgerTopicId: LEDGER });
    expect(res.raw.transactionId).toBe(p.txId);
    expect(res.raw).toMatchObject({ enrollmentId: 'enr1', binding: 'CONSENT_POSTED_BY_THIS_TOOL', allowances: { hbar: '200', usdc: '5' } });
    expect(res.raw.steps).toHaveLength(3);
  });

  test('when another account owns the identity it returns the owner steps and signs nothing', async () => {
    const { w, tool, agent } = enrollWorld({ ownerIsAgent: false });
    const rec = recordingStrategy();
    const res = await tool.execute(agent.client, { mode: AgentMode.CUSTOM_EXECUTE_TX, accountId: AGENT, transactionStrategy: rec.strategy }, params);

    expect(res.raw.status).toBe('ERROR');
    expect(res.raw.nextSteps).toHaveLength(2);
    expect(res.raw.nextSteps[0]).toContain(`must call approve(`);
    expect(res.raw.nextSteps[1]).toContain(`"decision":"ENROLL"`);
    expect(res.raw.nextSteps[1]).toContain(CONSENT_TOPIC);
    expect(res.raw.nextSteps[1]).toContain(OWNER);
    expect(rec.txs).toHaveLength(0);
    expect(w.paid).toHaveLength(0);
  });

  test('an existing owner consent and approval leave only the allowance', async () => {
    const { tool } = enrollWorld({ ownerIsAgent: false, approvedToTrustee: true, ownerConsent: true });
    const client = Client.forTestnet({ scheduleNetworkUpdate: false });
    const res = await tool.execute(client, { mode: AgentMode.RETURN_BYTES, accountId: AGENT }, params);
    client.close();
    expect(res.raw.binding).toBe('OWNER_CONSENT');
    expect(res.raw.transactions.map((t: { kind: string }) => t.kind)).toEqual(['ALLOWANCE']);
  });

  test('agentWallet binding needs no consent', async () => {
    const { tool } = enrollWorld({ ownerIsAgent: false, approvedToTrustee: true, walletIsAgent: true });
    const client = Client.forTestnet({ scheduleNetworkUpdate: false });
    const res = await tool.execute(client, { mode: AgentMode.RETURN_BYTES, accountId: AGENT }, params);
    client.close();
    expect(res.raw.binding).toBe('AGENT_WALLET');
    expect(res.raw.transactions).toHaveLength(1);
  });

  test('an already enrolled account pays nothing', async () => {
    const { w, tool, agent } = enrollWorld({ ownerIsAgent: true, enrolled: true });
    const res = await tool.execute(agent.client, { mode: AgentMode.AUTONOMOUS, accountId: AGENT }, params);
    expect(res.raw).toMatchObject({ status: 'SUCCESS', alreadyEnrolled: true, enrollmentId: 'enr0' });
    expect(w.paid).toHaveLength(0);
  });

  test('allowances above the operator limit are refused before any read or signature', async () => {
    const { w, tool, agent } = enrollWorld({ ownerIsAgent: true });
    const rec = recordingStrategy();
    const run = (p: typeof params) => tool.execute(agent.client, { mode: AgentMode.CUSTOM_EXECUTE_TX, accountId: AGENT, transactionStrategy: rec.strategy }, p);
    const hbar = await run({ ...params, hbarAllowanceTinybars: '20000000001' });
    expect(hbar.raw.status).toBe('ERROR');
    expect(hbar.raw.error).toContain('operator limit of 20000000000 tinybars (200 HBAR)');
    const usdc = await run({ ...params, usdcAllowanceAtomic: '1' }); // default USDC limit is 0
    expect(usdc.raw.error).toContain('operator limit of 0 micro-USDC');
    const bytes = await tool.execute(agent.client, { mode: AgentMode.RETURN_BYTES, accountId: AGENT }, { ...params, hbarAllowanceTinybars: '99999999999999' });
    expect(bytes.raw.error).toContain('operator limit');
    expect(rec.txs).toHaveLength(0);
    expect(w.seen).toHaveLength(0);
  });

  for (const [label, world] of [
    ['a changed payee', { payTo: '0.0.666' }],
    ['a price above the cap', { quarterTinybar: '999999999', quarterUsdc: '250001' }],
  ] as const) {
    test(`${label} aborts before any approval or consent runs`, async () => {
      const { w, tool, agent } = enrollWorld({ ownerIsAgent: true, ...world });
      const rec = recordingStrategy();
      const res = await tool.execute(agent.client, { mode: AgentMode.CUSTOM_EXECUTE_TX, accountId: AGENT, transactionStrategy: rec.strategy }, params);
      expect(res.raw.status).toBe('ERROR');
      expect(res.raw.error).toContain('Payment refused before any step ran');
      expect(rec.txs).toHaveLength(0);
      expect(w.seen.filter((x) => x.endsWith('+sig'))).toHaveLength(0);
    });
  }

  test('validates amounts and ids', async () => {
    const { w, tool, agent } = enrollWorld({ ownerIsAgent: true });
    for (const bad of [
      { ...params, hbarAllowanceTinybars: '0' },
      { ...params, hbarAllowanceTinybars: '-1' },
      { ...params, hbarAllowanceTinybars: '1.5' },
      { ...params, hbarAllowanceTinybars: '99999999999999999999' },
      { ...params, usdcAllowanceAtomic: 'all' },
      { ...params, ledgerTopicId: '0.0.x' },
      { ...params, agentId: '0x1' },
    ]) {
      const res = await tool.execute(agent.client, { mode: AgentMode.AUTONOMOUS, accountId: AGENT }, bad);
      expect(res.raw.status).toBe('ERROR');
      expect(res.raw.error).toContain('Invalid parameters');
    }
    expect(w.seen).toHaveLength(0);
  });
});
