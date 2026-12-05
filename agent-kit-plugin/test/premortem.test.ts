import { afterEach, describe, expect, test } from 'bun:test';
import { AgentMode } from '@hashgraph/hedera-agent-kit';
import { RejectToolPolicy } from '@hashgraph/hedera-agent-kit/policies';
import { FIDUCIARY_TESTNET } from '../src/config.ts';
import { createFiduciaryPlugin, fiduciaryPluginToolNames, type FiduciaryPluginOptions } from '../src/index.ts';
import { AGENT, ctx, envelope, failure, fakeWorld, FACILITATOR, HBAR, makeClient, offer } from './fakes.ts';

const AUDITOR = FIDUCIARY_TESTNET.auditorAccountId;
const ATTACKER = '0.0.666';
// $0.05 at the fake $0.048/HBAR rate; the default $0.10 cap allows up to ~212500001 tinybar.
const NICKEL_TINYBAR = '104166667';
const TARGET = '0.0.11726966';

const LEDGER_VIEW = {
  premortemId: 'pm_11111111-1111-1111-1111-111111111111',
  accountId: TARGET,
  basis: 'LEDGER',
  asset: 'USDC',
  runwayHours: 36.5,
  prepaidLiability: '400000',
  payables: '0',
  cash: '1250000',
  freeCash: '850000',
  risk: 'LOW',
  ledgerTopicId: '0.0.11726971',
  customers: 3,
  lastHeartbeatTs: '1764900000.000000001',
  petitionFiled: false,
  issues: [],
};

const ON_CHAIN_VIEW = {
  premortemId: 'pm_22222222-2222-2222-2222-222222222222',
  accountId: TARGET,
  basis: 'ON_CHAIN_ONLY',
  basisNote: 'No fiduciary.ledger/1 topic was given or enrolled: runway is cash over trailing on-chain outflows; prepaid liability and payables are unknown.',
  asset: 'USDC',
  runwayHours: null,
  prepaidLiability: null,
  payables: null,
  cash: '4820000',
  freeCash: null,
  risk: 'LOW',
  trailing: { windowHours: 168, outflowUsdMicro: '0', inflowUsdMicro: '120000', transactions: 4, truncated: false },
  ledgerTopicId: null,
  customers: null,
  lastHeartbeatTs: null,
  petitionFiled: null,
  issues: [],
};

let stop: (() => void) | undefined;
afterEach(() => stop?.());

function world(accepts: ReturnType<typeof offer>[], respond: () => Response, opts: FiduciaryPluginOptions = {}) {
  const { client, key } = makeClient();
  const w = fakeWorld({
    payerKey: key,
    accepts: { '/premortem': accepts },
    routes: (req, url) => (req.method === 'POST' && url.pathname === '/premortem' ? respond() : null),
  });
  stop = w.stop;
  const tool = createFiduciaryPlugin({ baseUrl: w.base, mirrorUrl: w.mirrorUrl, ...opts }).tools({}).find((t) => t.method === fiduciaryPluginToolNames.PREMORTEM_TOOL)!;
  return { w, tool, client };
}

const signed = (seen: string[]) => seen.filter((s) => s.endsWith('+sig'));

describe('fiduciary_premortem_tool', () => {
  test('LEDGER basis: pays the auditor $0.05 in HBAR and returns decimal-string amounts', async () => {
    const { w, tool, client } = world([offer({ amount: '50000' }), offer({ amount: NICKEL_TINYBAR, asset: HBAR })], () => envelope(LEDGER_VIEW));
    const res = await tool.execute(client, ctx(AgentMode.AUTONOMOUS), { accountId: TARGET, ledgerTopicId: '0.0.11726971' });

    expect(res.raw.status).toBe('SUCCESS');
    expect(w.paid).toHaveLength(1);
    const p = w.paid[0]!;
    expect(p.verified).toBe(true);
    expect(p.body).toEqual({ accountId: TARGET, ledgerTopicId: '0.0.11726971' });
    const legs = Object.fromEntries([...p.tx.hbarTransfers].map(([a, v]) => [a.toString(), v.toTinybars().toString()]));
    expect(legs).toEqual({ [AGENT]: `-${NICKEL_TINYBAR}`, [AUDITOR]: NICKEL_TINYBAR });
    expect(p.txId.startsWith(`${FACILITATOR}@`)).toBe(true);

    expect(res.raw.transactionId).toBe(p.txId);
    expect(res.raw).toMatchObject({
      basis: 'LEDGER',
      unit: 'USDC',
      risk: 'LOW',
      runwayHours: 36.5,
      cash: '1.25',
      freeCash: '0.85',
      prepaidLiability: '0.4',
      payables: '0',
      amountsAtomic: { cash: '1250000', freeCash: '850000', prepaidLiability: '400000', payables: '0' },
      customers: 3,
      petitionFiled: false,
      trailing: null,
    });
    expect(res.raw.payment).toMatchObject({ payTo: AUDITOR, asset: 'HBAR', amount: '1.04166667', settled: true });
    expect(res.raw.links.ledger).toBe('https://hashscan.io/testnet/topic/0.0.11726971');
    expect(res.humanMessage).toContain('risk LOW, runway 36.5 h');
    expect(res.humanMessage).toContain('prepaid liability 0.4');
    expect(() => JSON.stringify(res)).not.toThrow();
  });

  test('LEDGER basis in HBAR uses 8 decimals', async () => {
    const view = { ...LEDGER_VIEW, asset: 'HBAR', cash: '150000000', freeCash: '-50000000', prepaidLiability: '200000000', payables: '0', risk: 'HIGH', runwayHours: 0 };
    const { tool, client } = world([offer({ amount: '50000' })], () => envelope(view));
    const res = await tool.execute(client, ctx(AgentMode.AUTONOMOUS), { accountId: TARGET });
    expect(res.raw).toMatchObject({ unit: 'HBAR', cash: '1.5', freeCash: '-0.5', prepaidLiability: '2', risk: 'HIGH', runwayHours: 0 });
    expect(res.humanMessage).toContain('runway 0 h');
  });

  test('ON_CHAIN_ONLY basis: nulls stay null, cash is USD, null runway is explained', async () => {
    const { w, tool, client } = world([offer({ amount: '50000' }), offer({ amount: NICKEL_TINYBAR, asset: HBAR })], () => envelope(ON_CHAIN_VIEW));
    const res = await tool.execute(client, ctx(AgentMode.AUTONOMOUS), { accountId: TARGET });

    expect(res.raw.status).toBe('SUCCESS');
    expect(w.paid[0]!.body).toEqual({ accountId: TARGET });
    expect(res.raw).toMatchObject({
      basis: 'ON_CHAIN_ONLY',
      unit: 'USD',
      runwayHours: null,
      cash: '4.82',
      freeCash: null,
      prepaidLiability: null,
      payables: null,
      ledgerTopicId: null,
      petitionFiled: null,
      trailing: { windowHours: 168, outflowUsd: '0', inflowUsd: '0.12', transactions: 4, truncated: false },
    });
    expect(res.raw.basisNote).toContain('unknown');
    expect(res.raw.links.ledger).toBeNull();
    expect(res.humanMessage).toContain('runway unknown (no outflows in the window)');
    expect(res.humanMessage).toContain('Prepaid liability and payables are unknown');
  });

  test('refuses a changed payee before signing', async () => {
    const { w, tool, client } = world([offer({ amount: '50000', payTo: ATTACKER }), offer({ amount: NICKEL_TINYBAR, asset: HBAR, payTo: ATTACKER })], () => envelope(LEDGER_VIEW));
    const res = await tool.execute(client, ctx(AgentMode.AUTONOMOUS), { accountId: TARGET });
    expect(res.raw.status).toBe('ERROR');
    expect(res.raw.error).toContain('refused before signing');
    expect(w.paid).toHaveLength(0);
    expect(signed(w.seen)).toHaveLength(0);
  });

  test('refuses a price above the default $0.10 cap before signing', async () => {
    const { w, tool, client } = world([offer({ amount: '100001' }), offer({ amount: '220000000', asset: HBAR })], () => envelope(LEDGER_VIEW));
    const res = await tool.execute(client, ctx(AgentMode.AUTONOMOUS), { accountId: TARGET });
    expect(res.raw.status).toBe('ERROR');
    expect(res.raw.error).toContain('refused before signing');
    expect(signed(w.seen)).toHaveLength(0);
  });

  test('accepts up to the default cap, and a lower user cap refuses the list price', async () => {
    const atCap = world([offer({ amount: '100000' })], () => envelope(LEDGER_VIEW));
    expect((await atCap.tool.execute(atCap.client, ctx(AgentMode.AUTONOMOUS), { accountId: TARGET })).raw.status).toBe('SUCCESS');
    stop?.();
    const { w, tool, client } = world([offer({ amount: '50000' }), offer({ amount: NICKEL_TINYBAR, asset: HBAR })], () => envelope(LEDGER_VIEW), { maxPriceUsd: { premortem: '0.04' } });
    const res = await tool.execute(client, ctx(AgentMode.AUTONOMOUS), { accountId: TARGET });
    expect(res.raw.status).toBe('ERROR');
    expect(w.paid).toHaveLength(0);
  });

  test('validates params before anything else', async () => {
    const { w, tool, client } = world([offer({ amount: '50000' })], () => envelope(LEDGER_VIEW));
    for (const bad of [{}, { accountId: '0.0.01' }, { accountId: '1.2.3' }, { accountId: '0.0.5', ledgerTopicId: 'topic' }, { accountId: '0.0.5', extra: 'nope' }, { accountId: 5 }]) {
      const res = await tool.execute(client, ctx(AgentMode.AUTONOMOUS), bad);
      expect(res.raw.status).toBe('ERROR');
      expect(res.raw.error).toContain('Invalid parameters');
    }
    expect(w.seen).toHaveLength(0);
  });

  test('409 PAYMENT_ALREADY_USED is reported as a replay, not a charge', async () => {
    const { tool, client } = world([offer({ amount: '50000' })], () => failure(409, 'PAYMENT_ALREADY_USED', 'This payment was already used'));
    const res = await tool.execute(client, ctx(AgentMode.AUTONOMOUS), { accountId: TARGET });
    expect(res.raw.status).toBe('ERROR');
    expect(res.raw.error).toContain('PAYMENT_ALREADY_USED');
    expect(res.raw.error).toContain('not charged again');
  });

  test('a 422 for a bad ledger topic is reported as not charged', async () => {
    const { tool, client } = world([offer({ amount: '50000' })], () => failure(422, 'NOT_A_LEDGER', 'Topic memo is not fiduciary.ledger/1'));
    const res = await tool.execute(client, ctx(AgentMode.AUTONOMOUS), { accountId: TARGET, ledgerTopicId: '0.0.5' });
    expect(res.raw.error).toContain('NOT_A_LEDGER');
    expect(res.raw.error).toContain('No fee was charged');
  });

  test('a team policy blocks before any request, and RETURN_BYTES never signs', async () => {
    const { w, tool, client } = world([offer({ amount: '50000' })], () => envelope(LEDGER_VIEW));
    const blocked = await tool.execute(client, ctx(AgentMode.AUTONOMOUS, { hooks: [new RejectToolPolicy([fiduciaryPluginToolNames.PREMORTEM_TOOL])] }), { accountId: TARGET });
    expect(blocked.raw.error).toContain('blocked by policy');
    const bytes = await tool.execute(client, ctx(AgentMode.RETURN_BYTES), { accountId: TARGET });
    expect(bytes.raw.error).toContain('RETURN_BYTES');
    expect(w.seen).toHaveLength(0);
  });

  test('a 200 without a premortem body is an error', async () => {
    const { tool, client } = world([offer({ amount: '50000' })], () => envelope({ ok: true }));
    const res = await tool.execute(client, ctx(AgentMode.AUTONOMOUS), { accountId: TARGET });
    expect(res.raw.error).toContain('returned no premortem');
  });
});
