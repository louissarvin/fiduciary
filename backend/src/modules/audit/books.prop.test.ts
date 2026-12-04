import { describe, expect, test } from 'bun:test';
import fc from 'fast-check';
import type { MirrorAccount, MirrorTx } from '../../lib/hedera/mirror.ts';
import { isTied, tieOut, tieOutAsOf, tsLte, type Leg } from './books.ts';
import { HBAR, USDC } from './constants.ts';

const RUNS = { numRuns: 300 };
const NS = 1_000_000_000n;

// Mirror form "secs.nanos", sometimes with the fraction trimmed or missing.
const tsArb = fc.tuple(fc.bigInt(0n, 2_000_000_000n), fc.bigInt(0n, NS - 1n), fc.constantFrom('full', 'trim', 'none')).map(([s, n, form]) => {
  if (form === 'none') return { str: `${s}`, ns: s * NS };
  const frac = n.toString().padStart(9, '0');
  const str = form === 'trim' ? `${s}.${frac.replace(/0+$/, '') || '0'}` : `${s}.${frac}`;
  return { str, ns: s * NS + n };
});

describe('tsLte', () => {
  test('agrees with numeric comparison of secs.nanos', () => {
    fc.assert(
      fc.property(tsArb, tsArb, (a, b) => {
        expect(tsLte(a.str, b.str)).toBe(a.ns <= b.ns);
      }),
      RUNS
    );
  });

  test('is a total order: total, antisymmetric up to numeric equality, transitive', () => {
    fc.assert(
      fc.property(tsArb, tsArb, tsArb, (a, b, c) => {
        expect(tsLte(a.str, b.str) || tsLte(b.str, a.str)).toBe(true);
        if (tsLte(a.str, b.str) && tsLte(b.str, a.str)) expect(a.ns).toBe(b.ns);
        if (tsLte(a.str, b.str) && tsLte(b.str, c.str)) expect(tsLte(a.str, c.str)).toBe(true);
        expect(tsLte(a.str, a.str)).toBe(true);
      }),
      RUNS
    );
  });
});

const ASSETS = [HBAR, USDC, '0.0.9999'];
const legArb = fc.record({ asset: fc.constantFrom(...ASSETS), amount: fc.bigInt(-(10n ** 15n), 10n ** 15n) });

const asLeg = (l: { asset: string; amount: bigint }): Leg => ({
  ts: '1.0',
  txId: 'x',
  nonce: 0,
  txType: 'CRYPTOTRANSFER',
  asset: l.asset,
  amount: l.amount.toString(),
  dir: l.amount < 0n ? 'OUT' : 'IN',
  counterparties: [],
  approvalDebit: false,
  txPayer: 'x',
  kind: 'TRANSFER_IN',
  rail: null,
  usdMicro: null
});

describe('tieOut', () => {
  test('books per asset equal the sum of the legs and tie iff they equal live', () => {
    fc.assert(
      fc.property(fc.array(legArb, { maxLength: 30 }), fc.boolean(), (raw, matchLive) => {
        const sums = new Map<string, bigint>(ASSETS.map((a) => [a, 0n]));
        for (const l of raw) sums.set(l.asset, sums.get(l.asset)! + l.amount);
        const live = matchLive
          ? { hbar: sums.get(HBAR)!, tokens: new Map([USDC, '0.0.9999'].map((a) => [a, sums.get(a)!])) }
          : { hbar: sums.get(HBAR)! + 1n, tokens: new Map([[USDC, sums.get(USDC)!]]) };
        const t = tieOut(raw.map(asLeg), live);
        expect(t[HBAR]!.books).toBe(sums.get(HBAR)!.toString());
        for (const a of [USDC, '0.0.9999']) if (t[a]) expect(t[a]!.books).toBe(sums.get(a)!.toString());
        for (const r of Object.values(t)) expect(r.ok).toBe(r.books === r.live);
        if (matchLive) expect(isTied(t)).toBe(true);
        else expect(isTied(t)).toBe(false);
      }),
      RUNS
    );
  });

  test('skipped assets are left out of the tie', () => {
    fc.assert(
      fc.property(fc.array(legArb, { maxLength: 20 }), (raw) => {
        const t = tieOut(raw.map(asLeg), { hbar: 0n, tokens: new Map() }, new Set(['0.0.9999']));
        expect('0.0.9999' in t).toBe(false);
      }),
      RUNS
    );
  });
});

const ME = '0.0.5000';
const OTHER = '0.0.6000';
const NODE = '0.0.3';

const txArb = fc.record({
  secs: fc.integer({ min: 1_700_000_000, max: 1_700_000_100 }),
  nanos: fc.integer({ min: 0, max: 999_999_999 }),
  meIsPayer: fc.boolean(),
  success: fc.boolean(),
  fee: fc.integer({ min: 0, max: 1_000_000 }),
  hbarIn: fc.integer({ min: -1_000_000_000, max: 1_000_000_000 }),
  usdcIn: fc.integer({ min: -10_000_000, max: 10_000_000 })
});

type TxSpec = typeof txArb extends fc.Arbitrary<infer T> ? T : never;

function mirrorTx(x: TxSpec, i: number): MirrorTx {
  const ts = `${x.secs}.${String(x.nanos).padStart(9, '0')}`;
  const payer = x.meIsPayer ? ME : OTHER;
  const fee = (acct: string) => (acct === payer ? -x.fee : 0);
  const principal = x.success ? x.hbarIn : 0;
  return {
    transaction_id: `${payer}-${x.secs}-${i}`,
    consensus_timestamp: ts,
    name: 'CRYPTOTRANSFER',
    result: x.success ? 'SUCCESS' : 'INSUFFICIENT_PAYER_BALANCE',
    charged_tx_fee: x.fee,
    memo_base64: '',
    entity_id: null,
    parent_consensus_timestamp: null,
    nonce: 0,
    scheduled: false,
    batch_key: null,
    transfers: [
      { account: ME, amount: principal + fee(ME), is_approval: false },
      { account: OTHER, amount: -principal + fee(OTHER), is_approval: false },
      { account: NODE, amount: x.fee, is_approval: false }
    ].filter((t) => t.amount !== 0),
    token_transfers: x.success && x.usdcIn !== 0
      ? [
          { token_id: USDC, account: ME, amount: x.usdcIn, is_approval: false },
          { token_id: USDC, account: OTHER, amount: -x.usdcIn, is_approval: false }
        ]
      : [],
    nft_transfers: []
  };
}

describe('tieOutAsOf', () => {
  test('books tie to the raw mirror balance of every tx at or before the balance timestamp', () => {
    fc.assert(
      fc.property(fc.array(txArb, { maxLength: 15 }), fc.integer({ min: 1_700_000_000, max: 1_700_000_100 }), fc.integer({ min: 0, max: 999_999_999 }), (raw, s, n) => {
        const txs = raw.map(mirrorTx);
        const asOf = `${s}.${String(n).padStart(9, '0')}`;
        const seen = txs.filter((t) => tsLte(t.consensus_timestamp, asOf));
        const own = (list: { account: string; amount: number }[]) => list.filter((t) => t.account === ME).reduce((a, t) => a + t.amount, 0);
        const acct: MirrorAccount = {
          account: ME,
          alias: null,
          evm_address: '',
          created_timestamp: '1699999999.000000000',
          key: null,
          max_automatic_token_associations: 0,
          balance: {
            balance: seen.reduce((a, t) => a + own(t.transfers), 0),
            timestamp: asOf,
            tokens: [{ token_id: USDC, balance: seen.reduce((a, t) => a + own(t.token_transfers), 0) }]
          },
          deleted: false
        };
        const t = tieOutAsOf(txs, ME, acct);
        expect(isTied(t)).toBe(true);
      }),
      RUNS
    );
  });
});
