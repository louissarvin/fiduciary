import { describe, expect, test } from 'bun:test';
import Fastify from 'fastify';
import type { MirrorTx } from '../../lib/hedera/mirror.ts';
import type { Leg } from '../audit/books.ts';
import { causedCounts, foldTx, newImpactState, type Ours } from './impact.ts';
import { booksRoutes, type BooksView } from './routes.ts';
import { isSelfAudit, presentSelfAudit } from './selfAudit.ts';

const AUD = '0.0.10349659';
const TRU = '0.0.10349667';
const EST = '0.0.11716751';
const ours: Ours = { auditor: AUD, trustee: TRU, estates: new Set([EST]) };

const tx = (p: Partial<MirrorTx> & Pick<MirrorTx, 'transaction_id' | 'name'>): MirrorTx => ({
  consensus_timestamp: '1796380000.000000001', result: 'SUCCESS', charged_tx_fee: 100_000, memo_base64: '', entity_id: null,
  parent_consensus_timestamp: null, nonce: 0, scheduled: false, batch_key: null, transfers: [], token_transfers: [], nft_transfers: [], ...p,
});

describe('network impact fold', () => {
  const s = newImpactState();
  const sale = tx({
    transaction_id: '0.0.7162784-1796380000-000000001', name: 'CRYPTOTRANSFER',
    transfers: [{ account: '0.0.7162784', amount: -100_000, is_approval: false }, { account: '0.0.3', amount: 100_000, is_approval: false }],
    token_transfers: [{ token_id: '0.0.429274', account: '0.0.5000001', amount: -1_000_000, is_approval: false }, { token_id: '0.0.429274', account: AUD, amount: 1_000_000, is_approval: false }],
  });
  const submit = tx({ transaction_id: `${AUD}-1796380001-000000001`, name: 'CONSENSUSSUBMITMESSAGE', transfers: [{ account: AUD, amount: -50_000, is_approval: false }, { account: '0.0.98', amount: 50_000, is_approval: false }] });
  const payout = tx({
    transaction_id: `${TRU}-1796380002-000000001`, name: 'CRYPTOTRANSFER',
    transfers: [{ account: EST, amount: -500, is_approval: true }, { account: '0.0.5000002', amount: 500, is_approval: false }, { account: TRU, amount: -1_000, is_approval: false }, { account: '0.0.801', amount: 1_000, is_approval: false }],
  });
  const feedback = tx({
    transaction_id: '0.0.7314364-1796380003-000000001', name: 'ETHEREUMTRANSACTION',
    transfers: [{ account: AUD, amount: -300_000, is_approval: false }, { account: '0.0.98', amount: 300_000, is_approval: false }],
  });
  const failed = tx({ transaction_id: `${EST}-1796380004-000000001`, name: 'CRYPTOTRANSFER', result: 'INSUFFICIENT_PAYER_BALANCE', transfers: [{ account: EST, amount: -10, is_approval: false }, { account: '0.0.6000000', amount: 0, is_approval: false }] });
  const child = tx({ transaction_id: `${TRU}-1796380002-000000001`, name: 'CRYPTOTRANSFER', nonce: 1, consensus_timestamp: '1796380002.000000002' });

  for (const t of [sale, submit, payout, payout, feedback, failed, child]) foldTx(s, t, ours);

  test('counts each tx once by who paid, relayed EVM txs by their sender', () => {
    expect(causedCounts(s)).toEqual({ total: 4, auditor: 2, trustee: 1, estates: 1 });
  });
  test('touched excludes system, own and estate accounts, and failed txs', () => {
    expect([...s.touched].sort()).toEqual(['0.0.5000001', '0.0.5000002', '0.0.7162784']);
  });
});

const audit = {
  id: 'cmx0000000000000000000001', account: AUD, agentId: null, ledgerTopicId: '0.0.11716545', endpointUrl: null, payer: AUD,
  feeTxId: `self:${AUD}+${TRU}:2026-12-04T00:00:00.000Z`, status: 'done', attempts: 1, lockedAt: null, lastError: 'internal detail',
  books: { legs: ['secret'] }, patterns: null, reconciliation: null, testBuy: null, opinion: 'ADVERSE', figures: { sales: 10 },
  findings: [{ code: 'LEDGER_OVERSTATED_GT_25', score: null, detail: 'x' }], hashes: { report: 'ab' }, opinionSeq: 8,
  opinionTxId: `${AUD}-1796380000-000000001`, feedbackTx: null, model: 'm', createdAt: new Date(0), finishedAt: new Date(1000),
};

describe('self-audit', () => {
  test('marker', () => {
    expect(isSelfAudit(audit.feeTxId)).toBe(true);
    expect(isSelfAudit(`${AUD}-1796380000-000000001`)).toBe(false);
  });
  test('public view is consolidated, labelled and linked, never raw books or errors', () => {
    const v = presentSelfAudit(audit as never);
    const text = JSON.stringify(v);
    expect(v.source).toBe('SELF');
    expect(v.scope).toBe('CONSOLIDATED');
    expect(v.members).toEqual([AUD, TRU]);
    expect(v.opinion).toBe('ADVERSE');
    expect(v.links.opinionTx).toBe(`https://hashscan.io/testnet/transaction/${AUD}-1796380000-000000001`);
    expect(v.links.accounts).toEqual([`https://hashscan.io/testnet/account/${AUD}`, `https://hashscan.io/testnet/account/${TRU}`]);
    for (const s of ['secret', 'internal detail', 'self:']) expect(text).not.toContain(s);
  });
});

describe('GET /books', () => {
  const view: BooksView = {
    accounts: { auditor: AUD, trustee: TRU },
    ledgerTopicId: '0.0.11716545',
    pnl: { revenueUsdMicro: '1', costUsdMicro: '0', profitUsdMicro: '1', equityInUsdMicro: '0', payingCustomers: 1, entries: 1, byCategory: {},
      byCounterparty: [{ account: '0.0.7000002', relation: 'external', revenueUsdMicro: '1', entries: 1 }] },
    network: {
      auditsPublished: 3, accountsCreated: 2, cases: 2, batchCloses: 2, externalAudits: 1, demoAudits: 0, selfAudits: 2, estatesCreated: 2, erc8004Feedback: 1,
      accountsTouched: 12, transactionsCaused: { total: 4, auditor: 2, trustee: 1, estates: 1 },
      hcs: { LEDGER: { topicId: '0.0.11716545', messages: 33 } }, hcsMessagesPublished: 33, impactAsOf: '2026-12-04T00:00:00.000Z',
    },
    selfAudit: presentSelfAudit(audit as never),
    audits: { external: { total: 0, items: [] }, demo: { total: 0, items: [] }, demoAccounts: 2, cap: 50 },
  };

  test('keeps the original fields and adds impact and self-audit', async () => {
    const app = Fastify();
    await app.register(booksRoutes, { load: async () => view });
    const r = await app.inject({ url: '/books' });
    const body = r.json() as { success: boolean; data: BooksView };
    expect(r.statusCode).toBe(200);
    expect(body.success).toBe(true);
    expect(Object.keys(body.data)).toEqual(['accounts', 'ledgerTopicId', 'pnl', 'network', 'selfAudit', 'audits']);
    for (const k of ['auditsPublished', 'accountsCreated', 'cases', 'batchCloses', 'accountsTouched', 'transactionsCaused', 'hcs', 'erc8004Feedback']) {
      expect(body.data.network).toHaveProperty(k);
    }
    expect(body.data.selfAudit?.source).toBe('SELF');
    expect(body.data.selfAudit?.links.opinionMessage).toBe(`https://hashscan.io/testnet/transaction/${AUD}-1796380000-000000001`);
    await app.close();
  });
});

describe('external vs demo audits', async () => {
  const { auditListItem, demoClosure } = await import('./audits.ts');
  const OWNER = '0.0.10349727';
  const DESK2 = '0.0.11724724';
  const origins = [
    { account: DESK2, creator: OWNER, firstFunder: OWNER },
    { account: '0.0.7000001', creator: DESK2, firstFunder: DESK2 }, // a buyer the desk created
    { account: '0.0.7000002', creator: '0.0.2', firstFunder: '0.0.2' }, // faucet account: external
    { account: '0.0.7000003', creator: TRU, firstFunder: TRU }, // trustee-made (estate): operators are not roots
  ];
  const demo = await demoClosure([OWNER], [AUD, TRU], async (f) => origins.filter((o) => f.includes(o.creator!) || f.includes(o.firstFunder!)));

  test('closure follows creator and first funder from the seeds only', () => {
    expect([...demo.keys()].sort()).toEqual([AUD, TRU, '0.0.7000001', OWNER, DESK2].sort());
    expect(demo.get(DESK2)).toBe(`created or first funded by ${OWNER}`);
  });

  const row = { id: 'cmx0000000000000000000009', account: '0.0.7000002', payer: '0.0.7000002', feeTxId: '0.0.7162784-1796380000-000000001', status: 'done', opinion: 'CLEAN', opinionSeq: 15, opinionTxId: '0.0.10349659-1796380100-000000002', createdAt: new Date(0), finishedAt: new Date(1000) };
  test('an unrelated auditee and payer is external, with fee and opinion links', () => {
    const v = auditListItem(row, demo);
    expect(v.relation).toBe('EXTERNAL');
    expect(v.links.feeTx).toBe('https://hashscan.io/testnet/transaction/0.0.7162784-1796380000-000000001');
    expect(v.links.opinionMessage).toBe('https://hashscan.io/testnet/transaction/0.0.10349659-1796380100-000000002');
    expect(v.date).toBe(new Date(1000).toISOString());
  });
  test('a demo payer makes the audit DEMO even for an outside auditee', () => {
    const v = auditListItem({ ...row, payer: OWNER }, demo);
    expect(v.relation).toBe('DEMO');
    expect(v.relationReason).toBe(`payer ${OWNER}: demo seed`);
  });
});

describe('EQUITY_IN selection', async () => {
  const { equityLegs, faucetFunders } = await import('./equity.ts');
  const leg = (p: Partial<Leg>): Leg => ({
    ts: '1788446640.747871878', txId: '0.0.2-1788446637-229674711', nonce: 0, txType: 'CRYPTOTRANSFER', asset: '0.0.0', amount: '100000000000', dir: 'IN',
    counterparties: ['0.0.2'], approvalDebit: false, txPayer: '0.0.2', kind: 'TRANSFER_IN', rail: 'neutral', usdMicro: null, ...p,
  });
  const funders = new Set([...faucetFunders(), '0.0.10349727']);
  test('portal faucet and declared owner funding qualify', () => {
    const r = equityLegs(AUD, [leg({}), leg({ txId: '0.0.10349727-1-2', counterparties: ['0.0.10349727'], rail: null })], funders);
    expect(r.map((e) => [e.from, e.asset, e.amountAtomic])).toEqual([['0.0.2', 'HBAR', '100000000000'], ['0.0.10349727', 'HBAR', '100000000000']]);
  });
  test('sales, distributions, mints, rewards, strangers and fee accounts never qualify', () => {
    const bad = [
      leg({ kind: 'X402_SALE', rail: 'x402.org:exact' }),
      leg({ rail: 'fiduciary:distribution', counterparties: [EST] }),
      leg({ txType: 'TOKENCREATION', asset: '0.0.10394781', rail: 'other:TOKENCREATION', counterparties: [] }),
      leg({ rail: 'staking-reward', counterparties: ['0.0.800'] }),
      leg({ counterparties: ['0.0.5000001'] }),
      leg({ counterparties: ['0.0.2', '0.0.5000001'] }),
      leg({ counterparties: ['0.0.98'] }),
      leg({ dir: 'OUT', amount: '-5' }),
    ];
    expect(equityLegs(AUD, bad, funders)).toEqual([]);
  });
});

describe('accountsTouched topic writers', async () => {
  const { topicWriterAccounts } = await import('./impact.ts');
  test('consent payers count only as owners of live enrollments', () => {
    const r = topicWriterAccounts([{ account: '0.0.9001', ownerAccount: '0.0.9002' }, { account: '0.0.9003', ownerAccount: null }], [{ payer: '0.0.9002' }, { payer: '0.0.6666' }]);
    expect(r.sort()).toEqual(['0.0.9001', '0.0.9002', '0.0.9003']);
  });
});

describe('/books cache', async () => {
  const { cachedView } = await import('./routes.ts');
  test('concurrent callers share one load, and the result is reused for the TTL', async () => {
    let loads = 0;
    const view = cachedView(async () => {
      loads++;
      await Bun.sleep(20);
      return loads;
    }, 60_000);
    const log = {} as never;
    expect(await Promise.all([view(log), view(log), view(log)])).toEqual([1, 1, 1]);
    expect(await view(log)).toBe(1);
    expect(loads).toBe(1);
  });
  test('a failed load is not cached', async () => {
    let n = 0;
    const view = cachedView(async () => {
      if (n++ === 0) throw new Error('db down');
      return 'ok';
    }, 60_000);
    await expect(view({} as never)).rejects.toThrow('db down');
    expect(await view({} as never)).toBe('ok');
  });
});

describe('revenue by counterparty', async () => {
  const { counterpartyView, demoClosure } = await import('./audits.ts');
  const OWNER = '0.0.10349727';
  const demo = await demoClosure([OWNER], [AUD, TRU], async () => []);
  test('operators are self, closure members demo, everyone else external', () => {
    const rows = [
      { account: '0.0.7000002', n: 3, usd: '3000000' },
      { account: OWNER, n: 1, usd: '500000' },
      { account: AUD, n: 2, usd: '20000' },
    ];
    expect(counterpartyView(rows, demo)).toEqual([
      { account: '0.0.7000002', relation: 'external', revenueUsdMicro: '3000000', entries: 3 },
      { account: OWNER, relation: 'demo', revenueUsdMicro: '500000', entries: 1 },
      { account: AUD, relation: 'self', revenueUsdMicro: '20000', entries: 2 },
    ]);
  });
  test('a trustee fee from an estate takes the debtor relation, not external', () => {
    const ESTATE = '0.0.11717872';
    const rows = [{ account: ESTATE, n: 1, usd: '40000' }];
    expect(counterpartyView(rows, demo, new Map([[ESTATE, OWNER]]))).toEqual([
      { account: ESTATE, relation: 'demo', revenueUsdMicro: '40000', entries: 1, via: 'estate', debtor: OWNER },
    ]);
    expect(counterpartyView(rows, demo, new Map([[ESTATE, '0.0.7000002']]))[0]!.relation).toBe('external');
  });
});
