import { afterEach, describe, expect, test } from 'bun:test';
import { AgentMode } from '@hashgraph/hedera-agent-kit';
import { FIDUCIARY_TESTNET } from '../src/config.ts';
import { createFiduciaryPlugin, fiduciaryPluginToolNames } from '../src/index.ts';
import { AGENT, ctx, envelope, fakeWorld, HBAR, makeClient, offer } from './fakes.ts';

const TRUSTEE = FIDUCIARY_TESTNET.trusteeAccountId;
const CASE = 'cmx8ns5m00003rpw8icmtow7j';
const EVIDENCE = ['0.0.11726966@1796382060.000000001', '0.0.11726966-1796382061-000000002'];
const TWO_CENT_TINYBAR = '41666667';

let stop: (() => void) | undefined;
afterEach(() => stop?.());

function claimWorld(kase: { status: string; account?: string; closesInMs?: number; ledgerAsset?: 'USDC' | 'HBAR' }, payTo: string = TRUSTEE) {
  const { client, key } = makeClient();
  const w = fakeWorld({
    payerKey: key,
    accepts: { '/chapter/cases/:id/claims': [offer({ amount: '20000', payTo }), offer({ amount: TWO_CENT_TINYBAR, asset: HBAR, payTo })] },
    routes: (req, url) => {
      if (req.method === 'GET' && url.pathname === `/chapter/cases/${CASE}`) {
        return envelope({
          id: CASE,
          account: kase.account ?? '0.0.11726966',
          status: kase.status,
          claimsCloseAt: new Date(Date.now() + (kase.closesInMs ?? 3_600_000)).toISOString(),
          turnover: kase.ledgerAsset ? { ledgerAsset: kase.ledgerAsset } : null,
        });
      }
      if (req.method === 'POST' && url.pathname === `/chapter/cases/${CASE}/claims`) return envelope({ claimId: 'clm1', status: 'PENDING_PAYMENT', asset: kase.ledgerAsset ?? 'USDC' });
      return null;
    },
  });
  stop = w.stop;
  const tool = createFiduciaryPlugin({ baseUrl: w.base, mirrorUrl: w.mirrorUrl }).tools({}).find((t) => t.method === fiduciaryPluginToolNames.FILE_CLAIM_TOOL)!;
  return { w, tool, client };
}

describe('fiduciary_file_claim_tool', () => {
  test('converts the decimal amount for an HBAR case and pays the pinned trustee', async () => {
    const { w, tool, client } = claimWorld({ status: 'CLAIMS', ledgerAsset: 'HBAR' });
    const res = await tool.execute(client, ctx(AgentMode.AUTONOMOUS), { caseId: CASE, amount: '10.5', evidenceTxIds: EVIDENCE, note: 'unpaid kigo lookups' });

    expect(res.raw.status).toBe('SUCCESS');
    expect(w.paid).toHaveLength(1);
    expect(w.paid[0]!.verified).toBe(true);
    expect(w.paid[0]!.requirements).toMatchObject({ payTo: TRUSTEE, asset: HBAR });
    expect(w.paid[0]!.body).toEqual({ amount: '1050000000', evidenceTxIds: EVIDENCE, note: 'unpaid kigo lookups' });
    expect(res.raw).toMatchObject({ claimId: 'clm1', caseId: CASE, asset: 'HBAR', amount: '10.5', amountAtomic: '1050000000', accountId: AGENT });
    expect(res.raw.transactionId).toBe(w.paid[0]!.txId);
    expect(res.raw.payment.amount).toBe('0.41666667');
    expect(() => JSON.stringify(res)).not.toThrow();
  });

  test('USDC cases take at most 6 decimals', async () => {
    const { w, tool, client } = claimWorld({ status: 'CLAIMS' });
    const res = await tool.execute(client, ctx(AgentMode.AUTONOMOUS), { caseId: CASE, amount: '1.1234567', evidenceTxIds: EVIDENCE });
    expect(res.raw.status).toBe('ERROR');
    expect(w.paid).toHaveLength(0);
  });

  test('a closed case is refused before any payment', async () => {
    const { w, tool, client } = claimWorld({ status: 'DECIDED' });
    const res = await tool.execute(client, ctx(AgentMode.AUTONOMOUS), { caseId: CASE, amount: '1', evidenceTxIds: EVIDENCE });
    expect(res.raw.status).toBe('ERROR');
    expect(res.raw.error).toContain('not accepting claims');
    expect(w.seen.some((s) => s.startsWith('POST'))).toBe(false);
  });

  test('the debtor cannot claim against itself', async () => {
    const { w, tool, client } = claimWorld({ status: 'CLAIMS', account: AGENT });
    const res = await tool.execute(client, ctx(AgentMode.AUTONOMOUS), { caseId: CASE, amount: '1', evidenceTxIds: EVIDENCE });
    expect(res.raw.error).toContain('debtor');
    expect(w.seen.some((s) => s.startsWith('POST'))).toBe(false);
  });

  test('a claim fee to anyone but the trustee is refused before signing', async () => {
    const { w, tool, client } = claimWorld({ status: 'CLAIMS' }, FIDUCIARY_TESTNET.auditorAccountId);
    const res = await tool.execute(client, ctx(AgentMode.AUTONOMOUS), { caseId: CASE, amount: '1', evidenceTxIds: EVIDENCE });
    expect(res.raw.error).toContain('refused before signing');
    expect(w.seen.filter((s) => s.endsWith('+sig'))).toHaveLength(0);
  });

  test('validates params', async () => {
    const { w, tool, client } = claimWorld({ status: 'CLAIMS' });
    for (const bad of [
      { caseId: CASE, amount: '0', evidenceTxIds: EVIDENCE },
      { caseId: CASE, amount: '-3', evidenceTxIds: EVIDENCE },
      { caseId: CASE, amount: 5, evidenceTxIds: EVIDENCE },
      { caseId: CASE, amount: '1', evidenceTxIds: [] },
      { caseId: CASE, amount: '1', evidenceTxIds: ['0.0.1@x'] },
      { caseId: '../admin', amount: '1', evidenceTxIds: EVIDENCE },
      { caseId: CASE, amount: '1', evidenceTxIds: EVIDENCE, note: 'x'.repeat(501) },
      { caseId: CASE, amount: '1', evidenceTxIds: EVIDENCE, note: 'bell\u0007' },
    ]) {
      const res = await tool.execute(client, ctx(AgentMode.AUTONOMOUS), bad);
      expect(res.raw.status).toBe('ERROR');
      expect(res.raw.error).toContain('Invalid parameters');
    }
    expect(w.seen).toHaveLength(0);
  });
});
