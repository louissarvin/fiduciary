import { describe, expect, it } from 'bun:test';
import type { MirrorAccount, MirrorTx } from '../../lib/hedera/mirror.ts';
import { findTxId } from '../../lib/hedera/ids.ts';
import { consolidate, membersOf, feeBearer, isFunding, isTied, legsOf, priceLegs, tieOut, tieOutAsOf, totals, tsLte, type Books, type Leg } from './books.ts';
import { classOf, coCreatedWeight, combine, coreWeight, decayed, freshPayerWeight, machineTimingWeight, sequentialNeighbors } from './scoring.ts';
import { originFromRecords } from './graph.ts';
import { USDC, auditSource, isNeutral, selfFeeTxId, selfMembers } from './constants.ts';
import { decideOpinion, marginPct } from './opinion.ts';
import { summarize, type PayerFinding } from './patterns.ts';
import { finalize, reconcileRules, type Ledger, type Reconciliation } from './ledger.ts';
import { canonical, opinionMessage } from './publish.ts';
import { guardedFetch, offerProblem, resolvePublic, SsrfError } from './testBuy.ts';

const fx = (name: string) => Bun.file(new URL(`./fixtures/${name}`, import.meta.url)).json();
const DESK = '0.0.10349677';
const AUDITOR = '0.0.10349659';
const PGC = '0.0.10394781';
const RATE = 52_200n; // micro-USD per HBAR, fixed so figures are deterministic

const deskTxs: MirrorTx[] = await fx('desk-transactions.json');
const auditorTxs: MirrorTx[] = await fx('auditor-transactions.json');
const deskAcct: MirrorAccount = await fx('desk-account.json');
const auditorAcct: MirrorAccount = await fx('auditor-account.json');
const bundle = async (id: string): Promise<MirrorTx[]> => (await fx(`tx-${id}.json`)).transactions;

const live = (a: MirrorAccount) => ({ hbar: BigInt(a.balance.balance), tokens: new Map(a.balance.tokens.map((t) => [t.token_id, BigInt(t.balance)])) });
const kinds = (legs: Leg[]) => legs.map((l) => `${l.kind}${l.rail ? `/${l.rail}` : ''}:${l.asset}:${l.amount}`);

function makeBooks(account: string, legs: Leg[], assets: Books['assets'] = {}): Books {
  return {
    schema: 'fiduciary.books/1', account, window: { from: '0', to: '0' }, accountInfo: { created: '0', key: 'k', keyType: 'ECDSA_SECP256K1', evm: null },
    assets: { '0.0.0': { symbol: 'HBAR', decimals: 8, treasury: null, fungible: true, priced: true }, ...assets },
    rate: { microUsdPerHbar: RATE.toString(), source: 'test' }, legs, totals: totals(legs), tieOut: {}, tied: true, source: { txCount: 0, rounds: 1 },
  };
}

describe('noisy-OR relatedness', () => {
  it.each([
    [[], 0, 'ARMS_LENGTH'],
    [[95], 95, 'RELATED'],
    [[35, 25], 51, 'SUSPECT'], // fare402 buyer: CO_CREATED + SINGLE_PURPOSE
    [[40, 35], 61, 'SUSPECT'],
    [[20, 10], 28, 'ARMS_LENGTH'],
    [[35, 25, 40, 20], 77, 'SUSPECT'],
    [[35, 25, 40, 35], 81, 'RELATED'], // several weak signals add up
    [[100, 10], 100, 'RELATED'],
    [[150, -20], 100, 'RELATED'], // weights are clamped to 0..100
    [[39], 39, 'ARMS_LENGTH'],
    [[40], 40, 'SUSPECT'],
    [[80], 80, 'RELATED'],
  ] as const)('%p -> %p %s', (ws, score, cls) => {
    expect(combine([...ws])).toBe(score);
    expect(classOf(combine([...ws]))).toBe(cls);
  });
});

describe('hop decay', () => {
  it.each([
    ['AUDITEE', 1, 95],
    ['AUDITEE_FUNDER', 1, 81],
    ['AUDITEE', 2, 75],
    ['COSIGNER', 3, 52],
    ['AUDITEE_CREATOR', 2, 68],
    ['AUDITEE', 4, 0],
  ] as const)('%s at hop %d -> %d', (reason, hop, w) => expect(decayed(reason, hop)).toBe(w));
});

describe('behaviour weights', () => {
  it.each([
    [0, 35], [599, 35], [600, 20], [3599, 20], [3600, 0],
  ])('co-created %d s apart -> %d', (d, w) => expect(coCreatedWeight(d)).toBe(w));
  it.each([
    [10, 20], [3599, 20], [3600, 10], [86_399, 10], [86_400, 0],
  ])('fresh payer aged %d s -> %d', (d, w) => expect(freshPayerWeight(d)).toBe(w));
  it.each([
    [['0', '10', '20', '30', '40', '50'], 25], // metronome
    [['0', '10', '23', '31', '43', '50'], 10], // loosely regular
    [['0', '3', '100', '104', '900', '2000'], 0],
    [['0', '10', '20'], 0], // too few gaps to judge
  ])('machine timing %p -> %d', (ts, w) => expect(machineTimingWeight(ts).weight).toBe(w));
});

describe('leg classification (real mirror records)', () => {
  it('HAIKU_DESK: portal funding, blocky402 HBAR and token sales, x402 purchases paid by both facilitators', () => {
    const legs = deskTxs.flatMap((t) => legsOf(t, DESK));
    const k = kinds(legs);
    expect(k[0]).toBe('TRANSFER_IN/neutral:0.0.0:100000000000');
    expect(k.filter((x) => x.startsWith('X402_SALE/blocky402:exact:0.0.0:100000000'))).toHaveLength(5);
    expect(k.filter((x) => x === `X402_SALE/blocky402:exact:${PGC}:415800`)).toHaveLength(15);
    expect(k).toContain('TRANSFER_IN/fiduciary:distribution:0.0.0:1'); // paid by TRUSTEE: never funding
    expect(k).toContain('X402_PURCHASE/blocky402:exact:0.0.0:-10000000');
    expect(k).toContain('X402_PURCHASE/x402.org:exact:0.0.0:-10000000');
    expect(legs.filter((l) => l.kind === 'FEE')).toHaveLength(0); // facilitators paid every fee
    const sale = legs.find((l) => l.kind === 'X402_SALE' && l.asset === PGC)!;
    expect(sale.counterparties).toEqual(['0.0.10359475']); // TRUSTEE's 1% split is a co-recipient, not the buyer
  });

  it('AUDITOR: two x402 sales from HAIKU_DESK, two topic creations as FEE', () => {
    const legs = auditorTxs.flatMap((t) => legsOf(t, AUDITOR));
    expect(kinds(legs)).toEqual([
      'TRANSFER_IN/neutral:0.0.0:100000000000',
      'X402_SALE/blocky402:exact:0.0.0:10000000',
      'X402_SALE/x402.org:exact:0.0.0:10000000',
      'FEE:0.0.0:-38314175',
      'FEE:0.0.0:-38314175',
    ]);
    expect(legs.filter((l) => l.kind === 'X402_SALE').every((l) => l.counterparties[0] === DESK)).toBe(true);
  });

  it('Blocky402 transferExecutor: approved debit in a nonce 2 child is a sale', async () => {
    const legs = (await bundle('0.0.7162784-1795782121-277202676')).flatMap((t) => legsOf(t, '0.0.11539936'));
    expect(kinds(legs)).toEqual(['X402_SALE/blocky402:transferExecutor:0.0.0:10000000']);
    expect(legs[0]!.approvalDebit).toBe(true);
    expect(legs[0]!.counterparties).toEqual(['0.0.7318372']);
  });

  it('ETHEREUMTRANSACTION: relay pays, EVM sender bears the fee; child token transfer is CONTRACT_OUT', async () => {
    const txs = await bundle('0.0.7314364-1793935155-995052808');
    expect(feeBearer(txs[0]!)).toBe('0.0.11333304');
    expect(kinds(txs.flatMap((t) => legsOf(t, '0.0.11333304')))).toEqual(['FEE:0.0.0:-4573120', 'CONTRACT_OUT/CRYPTOTRANSFER:0.0.429274:-10000000']);
  });

  it('a transfer debiting the auditee but paid by another account is COSIGNED_OUT', async () => {
    const legs = (await bundle('0.0.11333252-1793962270-651795944')).flatMap((t) => legsOf(t, '0.0.11333304'));
    expect(kinds(legs)).toEqual(['COSIGNED_OUT/cosigner:0.0.11333252:0.0.429274:-10000000']);
  });

  it('estate payout executed by TRUSTEE is a distribution, not funding', async () => {
    const legs = (await bundle('0.0.10349667-1796320527-137679721')).flatMap((t) => legsOf(t, DESK));
    expect(kinds(legs)).toEqual(['TRANSFER_IN/fiduciary:distribution:0.0.0:31463589']);
    expect(legs.some(isFunding)).toBe(false);
  });

  it('x402.org USDC settlement: seller sees a sale, buyer a purchase, facilitator only fees', async () => {
    const txs = await bundle('0.0.9185802-1794032421-475200664');
    expect(kinds(txs.flatMap((t) => legsOf(t, '0.0.11333304')))).toEqual(['X402_SALE/x402.org:exact:0.0.429274:500000']);
    expect(kinds(txs.flatMap((t) => legsOf(t, '0.0.11339484')))).toEqual(['X402_PURCHASE/x402.org:exact:0.0.429274:-500000']);
    expect(kinds(txs.flatMap((t) => legsOf(t, '0.0.9185802')))).toEqual(['FEE:0.0.0:-1783651']);
  });
});

describe('tie-out', () => {
  it.each([
    ['HAIKU_DESK', DESK, deskTxs, deskAcct],
    ['AUDITOR', AUDITOR, auditorTxs, auditorAcct],
  ] as const)('%s books equal the live balance to the unit', (_n, id, txs, acct) => {
    const t = tieOut(txs.flatMap((x) => legsOf(x, id)), live(acct));
    expect(isTied(t)).toBe(true);
    expect(t['0.0.0']!.books).toBe(String(acct.balance.balance));
  });

  it('a balance that lags the transaction list still ties as of its own timestamp', () => {
    const settled = deskTxs.slice(0, -1);
    const lagged = tieOut(settled.flatMap((x) => legsOf(x, DESK)), live({ ...deskAcct, balance: { ...deskAcct.balance, balance: 0, tokens: [] } }));
    const acct = {
      ...deskAcct,
      balance: {
        timestamp: settled[settled.length - 1]!.consensus_timestamp,
        balance: Number(lagged['0.0.0']!.books),
        tokens: Object.entries(lagged).filter(([id]) => id !== '0.0.0').map(([token_id, v]) => ({ token_id, balance: Number(v.books) })),
      },
    };
    expect(isTied(tieOut(deskTxs.flatMap((x) => legsOf(x, DESK)), live(acct)))).toBe(false);
    expect(isTied(tieOutAsOf(deskTxs, DESK, acct))).toBe(true);
    // Without a balance timestamp every leg counts, as before.
    expect(isTied(tieOutAsOf(deskTxs, DESK, deskAcct))).toBe(isTied(tieOut(deskTxs.flatMap((x) => legsOf(x, DESK)), live(deskAcct))));
  });

  it('tsLte compares nanoseconds exactly', () => {
    expect(tsLte('1796325948.149540470', '1796325948.149540470')).toBe(true);
    expect(tsLte('1796325948.149540471', '1796325948.149540470')).toBe(false);
    expect(tsLte('1796325947.999999999', '1796325948.0')).toBe(true);
  });

  it('desk PGC token ties too', () => {
    const t = tieOut(deskTxs.flatMap((x) => legsOf(x, DESK)), live(deskAcct));
    expect(t[PGC]).toEqual({ books: '6237000', live: '6237000', ok: true });
  });

  it.each([
    ['a missed page (first tx dropped)', (txs: MirrorTx[]) => txs.slice(1), '0.0.0'],
    ['a missed token sale', (txs: MirrorTx[]) => txs.filter((t) => t.transaction_id !== '0.0.7162784-1788713352-579834930'), PGC],
  ])('fails on %s', (_n, mutate, asset) => {
    const t = tieOut(mutate(deskTxs).flatMap((x) => legsOf(x, DESK)), live(deskAcct));
    expect(isTied(t)).toBe(false);
    expect(t[asset]!.ok).toBe(false);
  });

  it('a live token with no legs counts as unexplained unless skipped (NFT)', () => {
    const l = live(auditorAcct);
    l.tokens.set('0.0.999999', 1n);
    const legs = auditorTxs.flatMap((x) => legsOf(x, AUDITOR));
    expect(isTied(tieOut(legs, l))).toBe(false);
    expect(isTied(tieOut(legs, l, new Set(['0.0.999999'])))).toBe(true);
  });

  it('failed transactions only move the fee', () => {
    const t = { ...auditorTxs[3]!, result: 'INSUFFICIENT_PAYER_BALANCE' };
    expect(kinds(legsOf(t, AUDITOR))).toEqual(['FEE:0.0.0:-38314175']);
  });
});

const payer = (account: string, usd: bigint, payments: number, relatedness: number): PayerFinding => ({
  account, payments, usdMicro: usd.toString(), units: {}, first: '1', last: '2', relatedness, class: classOf(relatedness), evidence: [], trace: null,
});
const saleLegs = (n: number, asset = '0.0.0', amount = '100000000'): Leg[] =>
  priceLegs(
    Array.from({ length: n }, (_, i) => ({
      ts: `${1000 + i}.0`, txId: `0.0.7162784-${1000 + i}-000000000`, nonce: 0, txType: 'CRYPTOTRANSFER', asset, amount, dir: 'IN' as const,
      counterparties: ['0.0.5000'], approvalDebit: false, txPayer: '0.0.7162784', kind: 'X402_SALE' as const, rail: 'blocky402:exact', usdMicro: null,
    })),
    RATE,
  );
const rec = (over: Partial<Reconciliation> = {}): Reconciliation => ({
  schema: 'fiduciary.reconciliation/1', account: 'x', topicId: 't',
  topic: { memo: '', submitKeySet: true, submitKeyIsAuditee: true, adminKeySet: false, foreignMessages: 0, incompleteChunkGroups: 0 },
  entries: 5, counts: {}, salesCoverage: 1, preLedgerSales: 0, overstatement: 0, revenueClaims: 5, seqGaps: [], unrecordedCount: 0, unrecorded: [], internalPayers: [], results: [],
  llm: { model: null, sent: 0, error: null }, ...over,
});
const core = { core: new Map([['0.0.1234', 'AUDITEE']]), origin: { account: '0.0.1234', created: null, creator: null, autoCreated: false, createTx: null, funders: [], key: null, evm: null } };

describe('opinion thresholds', () => {
  const books = makeBooks('0.0.1234', saleLegs(6));
  const indep = [payer('0.0.5001', 20_000n, 2, 0), payer('0.0.5002', 20_000n, 2, 10), payer('0.0.5003', 20_000n, 2, 30)];
  it.each([
    ['clean: 6 sales, 3 independent buyers, honest ledger', indep, rec(), 'CLEAN', []],
    ['no ledger', indep, null, 'QUALIFIED', ['NO_LEDGER']],
    ['related share 60%', [...indep, payer('0.0.6000', 90_000n, 1, 95)], rec(), 'ADVERSE', ['RELATED_SHARE_GE_50']],
    ['related share 25%', [...indep, payer('0.0.6000', 20_000n, 1, 95)], rec(), 'QUALIFIED', ['RELATED_SHARE_GE_15']],
    ['suspect share 25%', [...indep, payer('0.0.6000', 20_000n, 1, 55)], rec(), 'QUALIFIED', ['SUSPECT_SHARE_GE_25']],
    ['ledger overstated 30%', indep, rec({ overstatement: 0.3 }), 'ADVERSE', ['LEDGER_OVERSTATED_GT_25']],
    ['ledger overstated 10%', indep, rec({ overstatement: 0.1 }), 'QUALIFIED', ['LEDGER_OVERSTATED_GT_5']],
    ['ledger misses sales', indep, rec({ salesCoverage: 0.8 }), 'QUALIFIED', ['LEDGER_COVERAGE_LT_90']],
    ['open ledger topic', indep, rec({ topic: { ...rec().topic, submitKeySet: false } }), 'QUALIFIED', ['LEDGER_TOPIC_UNAUTHENTICATED']],
    ['two independent buyers', indep.slice(0, 2), rec(), 'QUALIFIED', ['FEWER_THAN_3_INDEPENDENT_BUYERS']],
  ] as const)('%s -> %s', (_n, payers, r, opinion, must) => {
    const pat = summarize(books, core, [...payers]);
    const o = decideOpinion(books, pat, r);
    expect(o.opinion).toBe(opinion);
    for (const b of must) expect(o.basis).toContain(b);
    if (opinion === 'CLEAN') expect(o.basis).toEqual([]);
  });

  it('only related buyers: adverse with no independent buyer', () => {
    const pat = summarize(books, core, [payer('0.0.6000', 60_000n, 6, 97)]);
    const o = decideOpinion(books, pat, rec());
    expect(o.opinion).toBe('ADVERSE');
    expect(o.basis).toEqual(expect.arrayContaining(['RELATED_SHARE_GE_50', 'NO_INDEPENDENT_BUYER']));
  });

  it('self-issued token sales: adverse, weighted by count when unpriced', () => {
    const tokenBooks = makeBooks('0.0.1234', saleLegs(6, '0.0.7777', '1000'), { '0.0.7777': { symbol: 'OWN', decimals: 6, treasury: '0.0.1235', fungible: true, priced: false } });
    const pat = summarize(tokenBooks, { ...core, core: new Map([['0.0.1234', 'AUDITEE'], ['0.0.1235', 'PAID_BY_AUDITEE']]) }, [payer('0.0.5001', 0n, 6, 0)]);
    expect(pat.weighting).toBe('count');
    const o = decideOpinion(tokenBooks, pat, rec());
    expect(o.opinion).toBe('ADVERSE');
    expect(o.basis).toEqual(expect.arrayContaining(['SELF_ISSUED_ASSET_GE_50', 'UNPRICED_REVENUE_ASSET']));
  });

  it('figures carry the Chapter contract shape', () => {
    const pat = summarize(books, core, [...indep, payer('0.0.6000', 20_000n, 1, 95)]);
    const f = decideOpinion(books, pat, rec()).figures;
    expect(Object.keys(f).sort()).toEqual(
      ['armsLengthMarginPct', 'armsLengthRevenueUsdMicro', 'costsUsdMicro', 'independentPayers', 'marginPct', 'payers', 'relatedRevenueUsdMicro', 'relatedSharePct', 'revenueUsdMicro', 'sales', 'washScore'].sort(),
    );
    expect(f.revenueUsdMicro).toBe((6n * RATE).toString()); // 6 x 1 HBAR at the fixed rate
    expect(f.relatedRevenueUsdMicro).toBe('20000');
    expect(f.armsLengthRevenueUsdMicro).toBe('60000');
    expect(f.relatedSharePct).toBe(25);
    expect(f.independentPayers).toBe(3);
  });

  it.each([
    [100n, 0n, 100], [100n, 25n, 75], [100n, 250n, 0], [0n, 10n, 0], [3n, 1n, 66.67],
  ])('margin of revenue %d cost %d -> %d%%', (r, c, m) => expect(marginPct(r, c)).toBe(m));
});

describe('ledger reconciliation (deterministic pass on HAIKU_DESK books)', () => {
  const legs = priceLegs(deskTxs.flatMap((t) => legsOf(t, DESK)), RATE);
  const books = makeBooks(DESK, legs, { [PGC]: { symbol: 'PGC', decimals: 6, treasury: '0.0.10349667', fungible: true, priced: false } });
  const entry = (seq: number, ts: string, body: unknown) => ({ seq, ts, writer: DESK, text: typeof body === 'string' ? body : JSON.stringify(body), json: typeof body === 'string' ? null : (body as Record<string, unknown>) });
  const ledger: Ledger = {
    topicId: '0.0.1', memo: 'desk', created: null, submitKey: 'k', adminKey: false, foreign: 0, rawMessages: 8, incompleteChunkGroups: 0,
    entries: [
      entry(1, '1788535404.0', { v: 1, seq: 1, type: 'REVENUE', customer: '0.0.10359475', amountAtomic: '100000000', txId: '0.0.7162784@1788535397.208263684' }),
      entry(2, '1788535483.0', { v: 1, seq: 2, type: 'REVENUE', customer: '0.0.10359475', amountAtomic: '99', txId: '0.0.7162784-1788535476-476844044' }),
      entry(3, '1788535490.0', { v: 1, seq: 3, type: 'REVENUE', customer: '0.0.10359475', amountAtomic: '100000000', txId: '0.0.7162784@1788535397.208263684' }),
      entry(4, '1788548400.0', 'sold a haiku to 0.0.10359475 for 1 HBAR'),
      entry(5, '1788548500.0', { v: 1, seq: 5, type: 'HEARTBEAT', runwayHours: 40 }),
      entry(6, '1788548600.0', { v: 1, seq: 7, type: 'REVENUE', customer: '0.0.42', amountAtomic: '5000000', txId: '0.0.9185802@1700000000.000000001' }),
      entry(7, '1788548700.0', { v: 1, seq: 8, type: 'COST', vendor: 'groq', amountAtomic: '1000', memo: 'inference' }),
      entry(8, '1788535500.0', { v: 1, seq: 9, type: 'PAYABLE_PAID', supplier: '0.0.10359475', amountAtomic: '100000000', txId: '0.0.7162784@1788535476.476844044' }),
    ],
  };
  const state = reconcileRules(books, ledger);
  const r = finalize(books, ledger, state, { model: null, sent: 0, error: null });
  const by = (seq: number) => r.results.find((x) => x.seq === seq)!;

  it.each([
    [1, 'MATCHED'],
    [2, 'MATCHED_AMOUNT_DIFF'],
    [3, 'DUPLICATE'],
    [4, 'MATCHED_FUZZY'],
    [5, 'NON_FINANCIAL'],
    [6, 'NOT_IN_BOOKS'],
    [7, 'NOT_A_SALE'],
    [8, 'INTERNAL_TRANSFER'],
  ])('entry %d -> %s', (seq, status) => expect(by(seq).status).toBe(status as never));

  it('coverage only counts sales since the topic existed', () => {
    const later = finalize(books, { ...ledger, created: '1788700000.0' }, state, { model: null, sent: 0, error: null });
    expect(later.preLedgerSales).toBe(5); // the 5 HBAR sales predate the topic
    expect(later.salesCoverage).toBeCloseTo(0 / 15);
  });

  it('flags the buyer logged as our own supplier, seq gaps, coverage and overstatement', () => {
    expect(r.internalPayers).toEqual(['0.0.10359475']);
    expect(r.seqGaps).toEqual([4, 6]);
    expect(r.salesCoverage).toBeCloseTo(3 / 20); // 3 of 20 on-chain sales logged
    // 5 revenue claims (1, 2, 3, 4, 6): 1, 2, 4 supported; duplicate 3 and fake 6 are not.
    expect(r.revenueClaims).toBe(5);
    expect(r.overstatement).toBeCloseTo(2 / 5);
  });

  it.each([
    ['0.0.7162784@1788535397.208263684', '0.0.7162784-1788535397-208263684'],
    ['0.0.7162784-1788535397-208263684', '0.0.7162784-1788535397-208263684'],
    ['https://hashscan.io/testnet/transaction/0.0.9185802-1794032421-475200664', '0.0.9185802-1794032421-475200664'],
    ['0.0.5@1700000000.5', '0.0.5-1700000000-000000005'],
    ['no id here', null],
  ])('findTxId(%s)', (s, out) => expect(findTxId(s)).toBe(out));
});

describe('consolidated books and fee matching', () => {
  const TRU = '0.0.10349667';
  const leg = (p: Partial<Leg> & Pick<Leg, 'txId' | 'kind' | 'dir' | 'amount'>): Leg => ({
    ts: '1796380000.000000001', nonce: 0, txType: 'CRYPTOTRANSFER', asset: '0.0.0', counterparties: [], approvalDebit: false, txPayer: AUDITOR, rail: null, usdMicro: null, ...p,
  });
  const aud = makeBooks(AUDITOR, [
    leg({ txId: '0.0.7162784-1796380000-000000001', kind: 'X402_SALE', dir: 'IN', amount: '100000000', counterparties: ['0.0.5001'] }),
    leg({ txId: `${AUDITOR}-1796380001-000000001`, kind: 'TRANSFER_OUT', dir: 'OUT', amount: '-50000000', counterparties: [TRU] }),
    leg({ txId: `${AUDITOR}-1796380001-000000001`, kind: 'FEE', dir: 'OUT', amount: '-100000', counterparties: ['0.0.802'] }),
    leg({ txId: `${AUDITOR}-1796380002-000000001`, kind: 'FEE', dir: 'OUT', amount: '-1117700', counterparties: ['0.0.802'], txType: 'CONSENSUSSUBMITMESSAGE' }),
  ]);
  const tru = makeBooks(TRU, [
    leg({ txId: `${AUDITOR}-1796380001-000000001`, kind: 'TRANSFER_IN', dir: 'IN', amount: '50000000', counterparties: [AUDITOR], rail: 'fiduciary:distribution' }),
    leg({ txId: '0.0.7162784-1796380003-000000001', kind: 'X402_SALE', dir: 'IN', amount: '25000000', counterparties: ['0.0.5002'], ts: '1796380003.000000001', txPayer: '0.0.7162784' }),
  ]);
  aud.tieOut = { '0.0.0': { books: '1', live: '1', ok: true } };
  tru.tieOut = { '0.0.0': { books: '2', live: '3', ok: false } };
  tru.tied = false;
  const c = consolidate([aud, tru]);

  it('eliminates intercompany legs on both sides and keeps fees', () => {
    expect(c.legs.map((l) => `${l.member}:${l.kind}:${l.amount}`)).toEqual([
      `${AUDITOR}:X402_SALE:100000000`, `${AUDITOR}:FEE:-100000`, `${AUDITOR}:FEE:-1117700`, `${TRU}:X402_SALE:25000000`,
    ]);
    expect(c.totals.salesUsdMicro).toBe(((125n * RATE) / 100n).toString());
    expect([...membersOf(c)]).toEqual([AUDITOR, TRU]);
    expect([...membersOf(aud)]).toEqual([AUDITOR]);
  });

  it('ties out per member and fails if any member does not tie', () => {
    expect(Object.keys(c.tieOut)).toEqual([`${AUDITOR}/0.0.0`, `${TRU}/0.0.0`]);
    expect(c.tied).toBe(false);
  });

  const entry = (seq: number, body: Record<string, unknown>) => ({ seq, ts: '1796380002.0', writer: AUDITOR, text: JSON.stringify(body), json: body });
  const fee = (amount: string, txId: string) => ({ v: 1, schema: 'fiduciary.ledger/1', type: 'COST', category: 'NETWORK_FEE', amount, asset: 'HBAR', counterparty: '0.0.802', txId });
  const ledger: Ledger = {
    topicId: '0.0.11716545', memo: 'fiduciary.ledger/1', created: null, submitKey: 'k', adminKey: false, foreign: 0, rawMessages: 5, incompleteChunkGroups: 0,
    entries: [
      entry(1, fee('1117700', `${AUDITOR}-1796380002-000000001`)),
      entry(2, fee('1117701', `${AUDITOR}-1796380002-000000001`)),
      entry(3, fee('100000', `${AUDITOR}-1796380009-000000001`)),
      entry(5, fee('1117700', `${AUDITOR}-1796380002-000000001`)),
      entry(4, { v: 1, schema: 'fiduciary.ledger/1', type: 'REVENUE', category: 'ENROLLMENT', amount: '25000000', asset: 'HBAR', counterparty: '0.0.5002', txId: '0.0.7162784-1796380003-000000001' }),
    ],
  };
  const r = finalize(c, ledger, reconcileRules(c, ledger), { model: null, sent: 0, error: null });
  const by = (seq: number) => r.results.find((x) => x.seq === seq)!;

  it.each([
    [1, 'MATCHED'], // exact fee, same tx
    [2, 'NOT_IN_BOOKS'], // fee off by one tinybar
    [3, 'NOT_IN_BOOKS'], // right amount, unknown tx
    [5, 'DUPLICATE'], // same fee posted twice
    [4, 'MATCHED'], // the other member's revenue ties in consolidated books
  ])('entry %d -> %s', (seq, status) => expect(by(seq).status).toBe(status as never));

  it('a matched fee is a cost, never revenue support', () => {
    expect(by(1)).toMatchObject({ kind: 'FEE', dir: 'OUT', claimType: 'PURCHASE' });
    expect(r.overstatement).toBe(0);
  });

  it('self-audit marker carries the members', () => {
    const id = selfFeeTxId([AUDITOR, TRU], new Date(0));
    expect(id).toBe(`self:${AUDITOR}+${TRU}:1970-01-01T00:00:00.000Z`);
    expect(selfMembers(id)).toEqual([AUDITOR, TRU]);
    expect(auditSource(id)).toBe('SELF');
    expect(auditSource(`${AUDITOR}-1796380002-000000001`)).toBe('PAID');
    expect(selfMembers(`${AUDITOR}-1796380002-000000001`)).toEqual([]);
    expect(selfMembers('self:0.0.1+evil:x')).toEqual([]);
  });
});

describe('publishing', () => {
  it('canonical JSON sorts keys and stringifies bigints', () => {
    expect(canonical({ b: 1n, a: [{ d: null, c: 'x' }], u: undefined })).toBe('{"a":[{"c":"x","d":null}],"b":"1"}');
  });

  it('OPINIONS message stays under 1024 bytes by dropping findings', () => {
    const f = { revenueUsdMicro: '123456789012', armsLengthRevenueUsdMicro: '123456789012', relatedRevenueUsdMicro: '123456789012', costsUsdMicro: '123456789012', sales: 99999, payers: 9999, independentPayers: 9999, marginPct: 99.99, armsLengthMarginPct: 99.99, washScore: 100, relatedSharePct: 99.99 };
    const h = 'f'.repeat(64);
    const msg = opinionMessage({
      auditId: 'c'.repeat(25), account: '0.0.10349677', source: 'SELF', members: ['0.0.10349677', '0.0.10349678'], opinion: 'QUALIFIED', figures: f, findings: Array.from({ length: 30 }, (_, i) => `SOME_LONG_FINDING_CODE_NUMBER_${i}`),
      hashes: { books: h, patterns: h, reconciliation: h, report: h }, model: 'openai/gpt-oss-120b', ts: new Date().toISOString(),
    });
    expect(new TextEncoder().encode(JSON.stringify(msg)).length).toBeLessThanOrEqual(1024);
    expect(msg.findings.length).toBeGreaterThan(0);
    expect(msg.source).toBe('SELF');
    expect(msg.members).toEqual(['0.0.10349677', '0.0.10349678']);
    expect(Object.keys(msg)).toEqual(expect.arrayContaining(['v', 'auditId', 'account', 'opinion', 'figures', 'findings', 'hashes', 'model', 'ts']));
  });
});

describe('test buy offer guard', () => {
  const ok = { scheme: 'exact', network: 'hedera:testnet', asset: '0.0.0', amount: '100000', payTo: DESK };
  it.each([
    ['payable', ok, null],
    ['wrong payee', { ...ok, payTo: '0.0.666' }, 'payTo'],
    ['over cap', { ...ok, amount: '200000001' }, 'cap'],
    ['USDC only', { ...ok, asset: '0.0.429274' }, 'asset'],
    ['other network', { ...ok, network: 'eip155:8453' }, 'unsupported'],
    ['executor flow', { ...ok, extra: { assetTransferMethod: 'transferExecutor' } }, 'transfer method'],
  ])('%s', (_n, offer, problem) => {
    const p = offerProblem(offer, DESK, 200_000_000n);
    if (problem === null) expect(p).toBeNull();
    else expect(p).toContain(problem);
  });
});

describe('SSRF guard', () => {
  it.each(['127.0.0.1', '10.1.2.3', '192.168.1.5', '169.254.169.254', '::1', '::ffff:169.254.169.254', 'fd00:ec2::254', '100.64.0.1', '0.0.0.0'])('blocks %s', async (ip) => {
    await expect(resolvePublic(ip)).rejects.toBeInstanceOf(SsrfError);
  });
  it.each(['8.8.8.8', '2606:4700:4700::1111'])('allows public %s', async (ip) => {
    expect((await resolvePublic(ip)).address).toBe(ip);
  });
  it.each(['http://example.com/', 'https://user:pw@example.com/', 'https://127.0.0.1/', 'https://2130706433/'])('refuses %s before connecting', async (url) => {
    await expect(guardedFetch()(url)).rejects.toBeInstanceOf(SsrfError);
  });
});

describe('origin parsing (real creation records)', () => {
  it('portal faucet hollow account: nonce 1 create, funding parent by tx id, creator 0.0.2 is neutral', async () => {
    const txs = await bundle('0.0.2-1796320058-438585259');
    const create = txs.find((t) => t.name === 'CRYPTOCREATEACCOUNT')!;
    const o = originFromRecords('0.0.11716759', create, txs);
    expect(o).toEqual({ creator: '0.0.2', autoCreated: true, createTx: '0.0.2-1796320058-438585259', funders: ['0.0.2'] });
    expect(isNeutral(o.creator)).toBe(true);
  });

  it('explicit create by HAIKU_OWNER: creator and funder are the owner', async () => {
    const txs: MirrorTx[] = (await fx('create-0.0.11716770.json')).transactions;
    const create = txs.find((t) => t.entity_id === '0.0.11716770')!;
    const o = originFromRecords('0.0.11716770', create, []);
    expect(o.creator).toBe('0.0.10349727');
    expect(o.funders).toEqual(['0.0.10349727']);
    expect(o.autoCreated).toBe(false);
  });
});

describe('core membership weights', () => {
  const core = new Map([
    ['0.0.10349677', 'AUDITEE'],
    ['0.0.10349727', 'AUDITEE_FUNDER'],
    ['0.0.11716751', 'PAID_BY_AUDITEE'],
    ['0.0.11716768', 'PAID_BY_AUDITEE'],
  ]);
  it.each([
    ['0.0.11716752', []], // demo customer next to a payee of the auditee: noise
    ['0.0.11716770', []],
    ['0.0.10349659', ['0.0.10349677']], // AUDITOR next to the auditee itself
  ])('sequential neighbours of %s', (p, out) => expect(sequentialNeighbors(core, p)).toEqual(out));
  it.each([
    ['PAID_BY_AUDITEE', false, 0], // supplier that never paid back
    ['PAID_BY_AUDITEE', true, 85], // circular flow
    ['COSIGNER', false, 95],
    ['AUDITEE_FUNDER', false, 85],
  ] as const)('%s (paid auditee: %p) -> %d', (r, paid, w) => expect(coreWeight(r, paid)).toBe(w));
});

describe('public audit view', async () => {
  const { present } = await import('./routes.ts');
  const row = {
    id: 'cmx0000000000000000000001', account: AUDITOR, agentId: null, ledgerTopicId: null, endpointUrl: null, payer: AUDITOR, feeTxId: `self:${AUDITOR}+0.0.10349667:1970-01-01T00:00:00.000Z`,
    status: 'done', attempts: 1, lockedAt: null, lastError: null, books: { members: [{ account: AUDITOR }, { account: '0.0.10349667' }] }, patterns: null, reconciliation: null,
    testBuy: null, opinion: 'ADVERSE', figures: null, findings: [], hashes: null, opinionSeq: null, opinionTxId: null, feedbackTx: null, model: null, createdAt: new Date(0), finishedAt: null,
  };
  it('labels self-audits and never links a marker as a tx', () => {
    const v = present(row as never);
    expect(v.source).toBe('SELF');
    expect(v.members).toEqual([AUDITOR, '0.0.10349667']);
    expect(v.links.feeTx).toBeNull();
  });
  it('paid audits keep the fee link', () => {
    const v = present({ ...row, feeTxId: '0.0.7162784-1796380000-000000001', books: null } as never);
    expect(v.source).toBe('PAID');
    expect(v.members).toBeNull();
    expect(v.links.feeTx).toBe('https://hashscan.io/testnet/transaction/0.0.7162784-1796380000-000000001');
  });
});

describe('signed ledger amounts', () => {
  const RELAY_TX = '0.0.7314364-1796455556-566098928';
  const refund: Leg = {
    ts: '1796455564.692275163', txId: RELAY_TX, nonce: 1, txType: 'CRYPTOTRANSFER', asset: USDC, amount: '1092592', dir: 'IN', counterparties: ['0.0.11741604'],
    approvalDebit: false, txPayer: '0.0.7314364', kind: 'TRANSFER_IN', rail: 'other:CRYPTOTRANSFER', usdMicro: '1092592',
  };
  const books = makeBooks(AUDITOR, [refund], { [USDC]: { symbol: 'USDC', decimals: 6, treasury: null, fungible: true, priced: true } });
  const e = (seq: number, amount: string) => {
    const body = { v: 1, schema: 'fiduciary.ledger/1', type: 'COST', category: 'TEST_BUY', amount, asset: 'USDC', counterparty: '0.0.11741604', txId: `${RELAY_TX}:usdc` };
    return { seq, ts: '1796455570.0', writer: AUDITOR, text: JSON.stringify(body), json: body };
  };
  const ledger: Ledger = { topicId: '0.0.1', memo: '', created: null, submitKey: 'k', adminKey: false, foreign: 0, rawMessages: 2, incompleteChunkGroups: 0, entries: [e(1, '-1092592')] };
  it('a negative cost on a suffixed tx id is a refund tied to the inbound leg', () => {
    const r = reconcileRules(books, ledger).results[0]!;
    expect(r).toMatchObject({ status: 'MATCHED', claimType: 'REFUND', dir: 'IN', txId: RELAY_TX });
  });
  it('the size must still match exactly', () => {
    expect(reconcileRules(books, { ...ledger, entries: [e(2, '-1092593')] }).results[0]!.status).toBe('MATCHED_AMOUNT_DIFF');
  });
});
