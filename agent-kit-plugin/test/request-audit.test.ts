import { afterEach, describe, expect, test } from 'bun:test';
import { AgentMode, AbstractHook, type PostSecondaryActionParams } from '@hashgraph/hedera-agent-kit';
import { RejectToolPolicy } from '@hashgraph/hedera-agent-kit/policies';
import { FIDUCIARY_TESTNET } from '../src/config.ts';
import { createFiduciaryPlugin, fiduciaryPluginToolNames } from '../src/index.ts';
import { acceptable, type PaymentLock } from '../src/x402.ts';
import { AGENT, ctx, envelope, fakeWorld, FACILITATOR, HBAR, makeClient, offer, USDC } from './fakes.ts';

const AUDITOR = FIDUCIARY_TESTNET.auditorAccountId;
const ATTACKER = '0.0.666';
const DOLLAR_TINYBAR = '2083333334';
const AUDIT_ID = 'cmabcdefghij0123456789';

const lock: PaymentLock = { payTo: AUDITOR, maxUsdcAtomic: 1_000_000n, maxTinybar: 2_125_000_001n, prefer: 'HBAR' };

describe('payment policy', () => {
  test('accepts the list price in USDC or HBAR to the pinned payee', () => {
    expect(acceptable(offer({ amount: '1000000' }), lock)).toBe(true);
    expect(acceptable(offer({ amount: DOLLAR_TINYBAR, asset: HBAR }), lock)).toBe(true);
  });

  test('refuses a changed payee, a higher price, other assets, networks and flows', () => {
    expect(acceptable(offer({ amount: '1000000', payTo: ATTACKER }), lock)).toBe(false);
    expect(acceptable(offer({ amount: '1000001' }), lock)).toBe(false);
    expect(acceptable(offer({ amount: '2125000002', asset: HBAR }), lock)).toBe(false);
    expect(acceptable(offer({ amount: '1', asset: '0.0.123' }), lock)).toBe(false);
    expect(acceptable(offer({ amount: '1', network: 'hedera:mainnet' }), lock)).toBe(false);
    expect(acceptable(offer({ amount: '1', scheme: 'upto' }), lock)).toBe(false);
    expect(acceptable(offer({ amount: '1', extra: { feePayer: FACILITATOR, paymentFlow: 'upfront' } }), lock)).toBe(false);
    expect(acceptable(offer({ amount: '0' }), lock)).toBe(false);
    expect(acceptable(offer({ amount: '-5' }), lock)).toBe(false);
  });
});

let stop: (() => void) | undefined;
afterEach(() => stop?.());

function auditWorld(accepts: ReturnType<typeof offer>[]) {
  const { client, key } = makeClient();
  let polls = 0;
  const w = fakeWorld({
    payerKey: key,
    accepts: { '/audit': accepts },
    routes: (req, url) => {
      if (req.method === 'POST' && url.pathname === '/audit') return envelope({ auditId: AUDIT_ID, status: 'queued', opinionUrl: `${w.base}/audit/${AUDIT_ID}` }, 202);
      if (url.pathname === `/audit/${AUDIT_ID}`) {
        polls++;
        return polls < 2
          ? envelope({ id: AUDIT_ID, status: 'running', opinion: null, figures: null, findings: null })
          : envelope({
              id: AUDIT_ID,
              status: 'done',
              opinion: 'QUALIFIED',
              figures: { revenueUsdMicro: '2410000', armsLengthRevenueUsdMicro: '640000', relatedRevenueUsdMicro: '1770000', costsUsdMicro: '500000', sales: 31, payers: 4, independentPayers: 3, marginPct: 79, armsLengthMarginPct: 21, washScore: 0, relatedSharePct: 73 },
              findings: [{ code: 'RELATED_SHARE_GE_50', score: 0.73, detail: 'related payers' }],
              tieOut: { ok: true },
              links: { opinionMessage: 'https://hashscan.io/testnet/topic/0.0.11716546/message/9' },
            });
      }
      return null;
    },
  });
  stop = w.stop;
  const plugin = createFiduciaryPlugin({ baseUrl: w.base, mirrorUrl: w.mirrorUrl, auditPollMs: 100, auditTimeoutMs: 5_000 });
  const tool = plugin.tools({}).find((t) => t.method === fiduciaryPluginToolNames.REQUEST_AUDIT_TOOL)!;
  return { w, tool, client, key };
}

describe('fiduciary_request_audit_tool', () => {
  test('pays the pinned auditor in HBAR, polls to done and shapes a JSON-safe result', async () => {
    const { w, tool, client } = auditWorld([offer({ amount: '1000000' }), offer({ amount: DOLLAR_TINYBAR, asset: HBAR })]);
    const seenByHook: PostSecondaryActionParams[] = [];
    class Capture extends AbstractHook {
      name = 'capture';
      description = 'records the final tool result like HcsAuditTrailHook would';
      relevantTools = [fiduciaryPluginToolNames.REQUEST_AUDIT_TOOL];
      override async postToolExecutionHook(p: PostSecondaryActionParams, method: string) {
        if (this.appliesToMethod(method)) seenByHook.push(p);
      }
    }
    const res = await tool.execute(client, ctx(AgentMode.AUTONOMOUS, { hooks: [new Capture()] }), { accountId: '0.0.11726966', ledgerTopicId: '0.0.11726971' });

    expect(res.raw.status).toBe('SUCCESS');
    expect(w.paid).toHaveLength(1);
    const p = w.paid[0]!;
    expect(p.verified).toBe(true);
    expect(p.requirements.asset).toBe(HBAR); // payer has no USDC, so auto picks HBAR
    expect(p.body).toEqual({ accountId: '0.0.11726966', ledgerTopicId: '0.0.11726971' });
    const legs = Object.fromEntries([...p.tx.hbarTransfers].map(([a, v]) => [a.toString(), v.toTinybars().toString()]));
    expect(legs).toEqual({ [AGENT]: `-${DOLLAR_TINYBAR}`, [AUDITOR]: DOLLAR_TINYBAR });
    expect(p.txId.startsWith(`${FACILITATOR}@`)).toBe(true);

    expect(res.raw.transactionId).toBe(p.txId);
    expect(res.raw.auditStatus).toBe('done');
    expect(res.raw.opinion).toBe('QUALIFIED');
    expect(res.raw.figuresUsd).toEqual({ revenue: '2.41', armsLengthRevenue: '0.64', relatedRevenue: '1.77', costs: '0.5' });
    expect(res.raw.payment).toMatchObject({ payTo: AUDITOR, asset: 'HBAR', amount: '20.83333334', amountAtomic: DOLLAR_TINYBAR, settled: true });
    expect(res.raw.links.feeTx).toContain('https://hashscan.io/testnet/transaction/0.0.9185802-');
    expect(res.humanMessage).toContain('QUALIFIED');
    expect(seenByHook).toHaveLength(1);
    expect(() => JSON.stringify(seenByHook[0]!.normalisedParams)).not.toThrow();
    expect(() => JSON.stringify(res)).not.toThrow();
  });

  test('refuses a changed payee before signing', async () => {
    const { w, tool, client } = auditWorld([offer({ amount: '1000000', payTo: ATTACKER }), offer({ amount: DOLLAR_TINYBAR, asset: HBAR, payTo: ATTACKER })]);
    const res = await tool.execute(client, ctx(AgentMode.AUTONOMOUS), { accountId: '0.0.11726966' });
    expect(res.raw.status).toBe('ERROR');
    expect(res.raw.error).toContain('refused before signing');
    expect(w.paid).toHaveLength(0);
    expect(w.seen.filter((s) => s.endsWith('+sig'))).toHaveLength(0);
  });

  test('refuses a price above the cap before signing', async () => {
    const { w, tool, client } = auditWorld([offer({ amount: '1000001' }), offer({ amount: '2200000000', asset: HBAR })]);
    const res = await tool.execute(client, ctx(AgentMode.AUTONOMOUS), { accountId: '0.0.11726966' });
    expect(res.raw.status).toBe('ERROR');
    expect(res.raw.error).toContain('refused before signing');
    expect(w.seen.filter((s) => s.endsWith('+sig'))).toHaveLength(0);
  });

  test('a lower user cap refuses the list price', async () => {
    const { w, client } = auditWorld([offer({ amount: '1000000' }), offer({ amount: DOLLAR_TINYBAR, asset: HBAR })]);
    const tool = createFiduciaryPlugin({ baseUrl: w.base, mirrorUrl: w.mirrorUrl, maxPriceUsd: { audit: '0.5' } }).tools({})[0]!;
    const res = await tool.execute(client, ctx(AgentMode.AUTONOMOUS), { accountId: '0.0.11726966' });
    expect(res.raw.status).toBe('ERROR');
    expect(w.paid).toHaveLength(0);
  });

  test('a team policy at the core-action stage blocks before any request', async () => {
    const { w, tool, client } = auditWorld([offer({ amount: '1000000' })]);
    const res = await tool.execute(client, ctx(AgentMode.AUTONOMOUS, { hooks: [new RejectToolPolicy([fiduciaryPluginToolNames.REQUEST_AUDIT_TOOL])] }), { accountId: '0.0.11726966' });
    expect(res.raw.status).toBe('ERROR');
    expect(res.raw.error).toContain('blocked by policy');
    expect(w.seen).toHaveLength(0);
  });

  test('RETURN_BYTES mode never signs a payment', async () => {
    const { w, tool, client } = auditWorld([offer({ amount: '1000000' })]);
    const res = await tool.execute(client, ctx(AgentMode.RETURN_BYTES), { accountId: '0.0.11726966' });
    expect(res.raw.status).toBe('ERROR');
    expect(res.raw.error).toContain('RETURN_BYTES');
    expect(w.seen).toHaveLength(0);
  });

  test('the operator must be the context account', async () => {
    const { w, tool, client } = auditWorld([offer({ amount: '1000000' })]);
    const res = await tool.execute(client, { mode: AgentMode.AUTONOMOUS, accountId: '0.0.777' }, { accountId: '0.0.11726966' });
    expect(res.raw.error).toContain('is not the client operator');
    expect(w.seen).toHaveLength(0);
  });

  test('validates params before anything else', async () => {
    const { w, tool, client } = auditWorld([offer({ amount: '1000000' })]);
    for (const bad of [
      { accountId: '0.0.01' },
      { accountId: '1.2.3' },
      { accountId: '0.0.5', endpointUrl: 'http://insecure.example/x' },
      { accountId: '0.0.5', ledgerTopicId: 'topic' },
      { accountId: '0.0.5', agentId: '-1' },
      { accountId: '0.0.5', extra: 'nope' },
    ]) {
      const res = await tool.execute(client, ctx(AgentMode.AUTONOMOUS), bad);
      expect(res.raw.status).toBe('ERROR');
    }
    expect(w.seen).toHaveLength(0);
  });

  test('a 4xx from Fiduciary is reported as not charged', async () => {
    const { client, key } = makeClient();
    const w = fakeWorld({
      payerKey: key,
      accepts: { '/audit': [offer({ amount: DOLLAR_TINYBAR, asset: HBAR })] },
      routes: () => new Response(JSON.stringify({ success: false, error: { code: 'ACCOUNT_NOT_FOUND', message: 'Account not found' }, data: null }), { status: 404 }),
    });
    stop = w.stop;
    const tool = createFiduciaryPlugin({ baseUrl: w.base, mirrorUrl: w.mirrorUrl }).tools({})[0]!;
    const res = await tool.execute(client, ctx(AgentMode.AUTONOMOUS), { accountId: '0.0.99999999' });
    expect(res.raw.status).toBe('ERROR');
    expect(res.raw.error).toContain('ACCOUNT_NOT_FOUND');
    expect(res.raw.error).toContain('No fee was charged');
  });

  test('prefers USDC when the payer holds enough', async () => {
    const { client, key } = makeClient();
    const w = fakeWorld({
      payerKey: key,
      accepts: { '/audit': [offer({ amount: DOLLAR_TINYBAR, asset: HBAR }), offer({ amount: '1000000', asset: USDC })] },
      routes: (_req, url) => (url.pathname === '/audit' ? envelope({ auditId: AUDIT_ID, status: 'queued', opinionUrl: 'x' }, 202) : envelope({ id: AUDIT_ID, status: 'failed' })),
      mirror: (_req, url) => (url.pathname.endsWith('/tokens') ? Response.json({ tokens: [{ token_id: USDC, balance: 5_000_000 }] }) : null),
    });
    stop = w.stop;
    const tool = createFiduciaryPlugin({ baseUrl: w.base, mirrorUrl: w.mirrorUrl, auditPollMs: 100 }).tools({})[0]!;
    const res = await tool.execute(client, ctx(AgentMode.AUTONOMOUS), { accountId: '0.0.11726966' });
    expect(w.paid[0]!.requirements.asset).toBe(USDC);
    expect(res.raw.payment).toMatchObject({ asset: 'USDC', amount: '1' });
    expect(res.raw.auditStatus).toBe('failed');
  });
});
