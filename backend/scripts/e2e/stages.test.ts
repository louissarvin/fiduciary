import { describe, expect, test } from 'bun:test';
import { tmpdir } from 'node:os';
import type { Config } from './config.ts';
import { realDeps, type Deps, type RunResult } from './deps.ts';
import { newCheckpoint, type RunCtx, type StageName } from './machine.ts';
import { buildStages, preflight, type Env } from './stages.ts';

const FID = 'http://fid';
const DESK = '0.0.11726966';
const cfg: Config = {
  desk: 'desk3', chain: 'sepolia', repo: '/r', backendDir: '/r/backend', demoDir: '/r/demo-agent', e2eDir: '/r/backend/scripts/e2e', deskHome: '/r/demo-agent/instances/desk3',
  deskEnvFile: '/r/demo-agent/instances/desk3/.env', backendEnvFile: '/r/backend/.env', deskUrl: 'http://desk', deskPort: 3820, proxyPort: 3821,
  fiduciaryUrl: FID, mirrorUrl: 'http://mirror', outFile: '/tmp/x.json', tunnelLog: '/tmp/t.log', buyers: ['BUYER_1', 'BUYER_2'], salesPerBuyer: 5, everySec: 0,
  payableHbar: 10, auditor: '0.0.10349659', trustee: '0.0.10349667', minGoingConcernMicro: 1_000_000n, keepHbar: null, coSign: false, fakeClaimHbar: 15,
  fakeClaimNote: 'note', bidders: ['HAIKU_DESK', 'HAIKU_OWNER'], bids: [{ share: 0.8, price: 1.5 }, { share: 0.6, price: 1.25 }], timeouts: {}, minBidMicro: 1_000_000n,
  fundUsdcMicro: 5_000_000n,
};
const demoState = {
  agentId: '242',
  accounts: {
    BUYER_1: { accountId: '0.0.901', evm: '0x01' },
    BUYER_2: { accountId: '0.0.902', evm: '0x02' },
    FAKE_CLAIMANT: { accountId: '0.0.11716770', evm: '0x03' },
    QUILL: { accountId: '0.0.11716768', evm: '0x04' },
  },
};

type Script = string | (() => string);
type Fake = { routes: Record<string, unknown>; runs: { cmd: string[]; env?: Record<string, string> }[]; killed: number[]; procs: Record<number, string>; scripts: Record<string, Script> };

function harness(routes: Record<string, unknown>, scripts: Record<string, Script> = {}, procs: Record<number, string> = {}, over: Partial<Config> = {}, files: Record<string, string> = {}) {
  const f: Fake = { routes, runs: [], killed: [], procs, scripts };
  const deps: Deps = {
    http: async <T>(url: string) => {
      const body = typeof f.routes[url] === 'function' ? (f.routes[url] as () => unknown)() : f.routes[url];
      return { status: body === undefined ? 404 : 200, body: (body ?? null) as T, text: JSON.stringify(body ?? null) };
    },
    run: async (cmd, o): Promise<RunResult> => {
      f.runs.push({ cmd, env: o.env });
      const key = Object.keys(f.scripts).find((k) => cmd.some((c) => c.endsWith(k)));
      const out = key ? f.scripts[key]! : '';
      return { code: 0, stdout: typeof out === 'function' ? out() : out, stderr: '' };
    },
    spawnDetached: () => 1,
    procCommand: (pid) => f.procs[pid] ?? null,
    kill: (pid) => void f.killed.push(pid),
    which: () => '/usr/bin/x',
    readFile: (p) => files[p] ?? (p.endsWith('demo-state.json') ? JSON.stringify(demoState) : null),
    sleep: async () => undefined,
    now: () => Date.parse('2026-12-04T20:00:00.000Z'),
  };
  const env: Env = { cfg: { ...cfg, ...over }, deps };
  const cp = newCheckpoint('desk3', '2026-12-04T19:00:00.000Z');
  cp.data.deskAccount = DESK;
  const logs: string[] = [];
  const ctx: Env & RunCtx = { ...env, cp, persist: () => undefined, log: (m) => logs.push(m), signal: new AbortController().signal };
  const stage = (n: StageName) => buildStages(env).find((s) => s.name === n)!;
  return { f, cp, ctx, logs, stage, env };
}

const data = (d: unknown) => ({ success: true, error: null, data: d });
const caseView = (over: Record<string, unknown> = {}) => ({
  id: 'k1', account: DESK, status: 'CLAIMS', chapter: null, trigger: 'INSOLVENT', estateAccount: '0.0.777', claimsCloseAt: null, stalled: false, successorEvm: null,
  decision: null, closeResult: null, claims: [], events: [], payouts: [], docketTopicId: '0.0.11716547', ...over,
});

describe('waitCase', () => {
  test('ignores an old closed case and records the new one', async () => {
    const h = harness({
      [`${FID}/chapter/enrollments/${DESK}`]: data({ id: 'e1', status: 'IN_CASE', ownerAccount: '0.0.10349727', agentId: '242', cases: [
        { id: 'new', status: 'OPEN', trigger: 'INSOLVENT', createdAt: '2026-12-04T19:59:00Z' },
        { id: 'old', status: 'CLOSED', trigger: 'INSOLVENT', createdAt: '2026-12-01T00:00:00Z' },
      ] }),
      [`${FID}/chapter/cases/new`]: data(caseView({ id: 'new', status: 'OPEN' })),
    });
    h.cp.stages.spendDown = { status: 'done', at: '2026-12-04T19:58:00.000Z' };
    const out = await h.stage('waitCase').run(h.ctx);
    expect(out.status).toBe('done');
    expect(h.cp.data.caseId).toBe('new');
  });
});

describe('fakeClaim', () => {
  test('files once through file-claim.ts with backend then desk env files', async () => {
    const h = harness(
      { [`${FID}/chapter/cases/k1`]: data(caseView()) },
      { 'file-claim.ts': 'x\n{\n "http": 200,\n "settle": {"transaction": "0.0.1@1.2"},\n "response": {"data": {"claimId": "c9"}}\n}\n' },
    );
    h.cp.data.caseId = 'k1';
    const out = await h.stage('fakeClaim').run(h.ctx);
    expect(out).toMatchObject({ status: 'done', data: { claimId: 'c9', claimant: '0.0.11716770' } });
    const cmd = h.f.runs[0]!.cmd;
    expect(cmd.slice(0, 3)).toEqual(['bun', '--env-file=/r/backend/.env', '--env-file=/r/demo-agent/instances/desk3/.env']);
    expect(cmd).toContain('1500000000');
    const again = await h.stage('fakeClaim').run(h.ctx);
    expect(again.status).toBe('skipped');
    expect(h.f.runs.length).toBe(1);
  });

  test('skips when the claimant already filed in the case', async () => {
    const h = harness({ [`${FID}/chapter/cases/k1`]: data(caseView({ claims: [{ claimant: '0.0.11716770', source: 'FILED' }] })) });
    h.cp.data.caseId = 'k1';
    expect((await h.stage('fakeClaim').run(h.ctx)).status).toBe('skipped');
    expect(h.f.runs).toEqual([]);
  });
});

describe('bids', () => {
  test('chapter 7 skips the auction stages', async () => {
    const h = harness({});
    h.cp.data.caseId = 'k1';
    h.cp.data.chapter = '7';
    expect((await h.stage('bids').run(h.ctx)).status).toBe('skipped');
    expect((await h.stage('waitAuctionSettled').run(h.ctx)).status).toBe('skipped');
    expect(h.f.runs).toEqual([]);
  });

  test('two bidders sized from the floor; a placed bid is not repeated', async () => {
    const h = harness(
      {
        [`${FID}/chapter/cases/k1/auction`]: data({ phase: 'LIVE', chainId: 11155111, auction: '0xa', endBlock: '10', floorUsdcPerShare: '0.025000', bids: 0, latest: null, result: null }),
        [`${FID}/chapter/cases/k1`]: data(caseView({ status: 'AUCTION', decision: { chapter: '11', supply: '100' } })),
      },
      {
        'bidder-status.ts': '{"bidders":[{"role":"HAIKU_DESK","address":"0x1","usdc":"20","eth":"0.01"},{"role":"HAIKU_OWNER","address":"0x2","usdc":"20","eth":"0.01"}]}',
        'bid-auction.ts': '{\n "bidder": "0x2",\n "bidId": "1",\n "bidTx": "0xbb"\n}',
      },
    );
    h.cp.data.caseId = 'k1';
    h.cp.data.chapter = '11';
    h.cp.data.bids = { HAIKU_DESK: { bidTx: '0xaa', amountUsdc: '2.000000', maxPerShareUsdc: '0.037500' } };
    const out = await h.stage('bids').run(h.ctx);
    expect(out.status).toBe('done');
    const bidRuns = h.f.runs.filter((r) => r.cmd.includes('scripts/bid-auction.ts'));
    expect(bidRuns.map((r) => r.cmd.slice(-4))).toEqual([['HAIKU_OWNER', 'k1', '1.500000', '0.031300']]);
    expect(h.logs.join('\n')).toContain('etherscan.io/tx/0xbb');
    expect(bidRuns[0]!.cmd[1]).toBe('--env-file=/r/backend/.env');
  });

  test('refuses to bid beyond a wallet balance', async () => {
    const h = harness(
      {
        [`${FID}/chapter/cases/k1/auction`]: data({ phase: 'LIVE', chainId: 11155111, floorUsdcPerShare: '0.5', bids: 0 }),
        [`${FID}/chapter/cases/k1`]: data(caseView({ decision: { chapter: '11', supply: '100' } })),
      },
      { 'bidder-status.ts': '{"bidders":[{"role":"HAIKU_DESK","usdc":"3"},{"role":"HAIKU_OWNER","usdc":"30"}]}' },
    );
    h.cp.data.caseId = 'k1';
    h.cp.data.chapter = '11';
    await expect(h.stage('bids').run(h.ctx)).rejects.toThrow('HAIKU_DESK holds 3 USDC, needs 40.000000');
  });
});

describe('demand', () => {
  test('buys only what the mirror says is missing', async () => {
    const sale = (buyer: string) => ({ transaction_id: 't', result: 'SUCCESS', transfers: [{ account: buyer, amount: -5 }, { account: DESK, amount: 5 }] });
    const q = (b: string) => `http://mirror/api/v1/transactions?account.id=${b}&transactiontype=CRYPTOTRANSFER&result=success&limit=100&order=desc`;
    let after = false;
    const h = harness({
      [q('0.0.901')]: () => ({ transactions: Array(after ? 5 : 2).fill(sale('0.0.901')), links: { next: null } }),
      [q('0.0.902')]: { transactions: Array(5).fill(sale('0.0.902')), links: { next: null } },
    });
    h.ctx.deps.run = async (cmd) => {
      h.f.runs.push({ cmd });
      after = true;
      return { code: 0, stdout: '', stderr: '' };
    };
    const out = await h.stage('demand').run(h.ctx);
    expect(h.f.runs.map((r) => r.cmd.slice(-3))).toEqual([['BUYER_1', '3', '0']]);
    expect(out.data).toEqual({ sales: { BUYER_1: 5, BUYER_2: 5 }, totalSales: 10 });
  });
});

describe('audit', () => {
  test('aborts below the going-concern minimum and forgets the audit', async () => {
    const h = harness({
      [`${FID}/audit/a1`]: data({ status: 'done', opinion: 'QUALIFIED', figures: { costsUsdMicro: '300000' }, findings: [], payers: [{ account: '0.0.901', class: 'ARMS_LENGTH', usdMicro: '900000', payments: 18 }], links: {} }),
    });
    h.cp.data.tunnel = { url: 'https://x.trycloudflare.com' };
    h.cp.data.auditId = 'a1';
    await expect(h.stage('audit').run(h.ctx)).rejects.toThrow('going concern $0.60 below $1.00');
    expect(h.cp.data.auditId).toBeUndefined();
  });

  test('passes with enough arm\'s-length revenue', async () => {
    const h = harness({
      [`${FID}/audit/a1`]: data({ status: 'done', figures: { costsUsdMicro: '300000' }, payers: [{ account: '0.0.901', class: 'ARMS_LENGTH', usdMicro: '1900000' }] }),
    });
    h.cp.data.tunnel = { url: 'https://x.trycloudflare.com' };
    h.cp.data.auditId = 'a1';
    expect(await h.stage('audit').run(h.ctx)).toMatchObject({ status: 'done', data: { goingConcernUsd: '$1.60' } });
  });
});

describe('teardown', () => {
  test('kills only pids that still run what this run started', async () => {
    const h = harness({}, {}, { 11: '/opt/homebrew/bin/cloudflared tunnel --url http://127.0.0.1:3821', 12: '/usr/bin/vim notes' });
    h.cp.data.tunnel = { proxyPid: 12, cloudflaredPid: 11, url: 'u', logOffset: 0, startedAt: 'x' };
    await h.stage('teardown').run(h.ctx);
    expect(h.f.killed).toEqual([11]);
    expect((h.cp.data.tunnel as { stoppedAt?: string }).stoppedAt).toBeDefined();
  });
});

describe('realDeps.run', () => {
  test('children never inherit this process env', async () => {
    process.env.E2E_TEST_PRIVATE_KEY = 'secret';
    try {
      const r = await realDeps.run(['bun', '--no-env-file', '-e', 'console.log(process.env.E2E_TEST_PRIVATE_KEY ?? "absent", process.env.EXTRA)'], { cwd: tmpdir(), env: { EXTRA: 'given' }, prefix: '' });
      expect(r.stdout.trim()).toBe('absent given');
    } finally {
      delete process.env.E2E_TEST_PRIVATE_KEY;
    }
  });
});

describe('hedera chain', () => {
  const USDC = '0x0000000000000000000000000000000000068cda';
  const hedera: Partial<Config> = { chain: 'hedera', bidders: ['HAIKU_OWNER', 'AUDITOR'] };
  const live = { phase: 'LIVE', chainId: 296, currency: { address: USDC, symbol: 'USDC', decimals: 6, kind: 'USD_STABLE' }, auction: '0xa', endBlock: '10', floorUsdcPerShare: '0.025000', bids: 0, latest: null, result: null };
  const row = (role: string, over: Record<string, unknown> = {}) => ({ role, address: '0x1', account: '0.0.5', usdc: '20.000000', hbar: '100.0000', associated: true, ...over });
  const status = (...rows: unknown[]) => JSON.stringify({ chain: 'hedera', bidders: rows });
  const decided = data(caseView({ status: 'AUCTION', decision: { chapter: '11', supply: '100' } }));

  test('bids through bid-hedera.ts with the API url and prints HashScan links', async () => {
    const h = harness(
      { [`${FID}/chapter/cases/k1/auction`]: data(live), [`${FID}/chapter/cases/k1`]: decided },
      {
        'bidder-status.ts': status(row('HAIKU_OWNER'), row('AUDITOR')),
        'bid-hedera.ts': '{\n "bidder": "0x2",\n "bidId": "1",\n "bidTx": "0xbb",\n "hashscan": "https://hashscan.io/testnet/transaction/1796.1"\n}',
      },
      {},
      hedera,
    );
    h.cp.data.caseId = 'k1';
    h.cp.data.chapter = '11';
    expect((await h.stage('bids').run(h.ctx)).status).toBe('done');
    const status_ = h.f.runs.find((r) => r.cmd.some((c) => c.endsWith('bidder-status.ts')))!.cmd;
    expect(status_.slice(-4)).toEqual(['--chain', 'hedera', 'HAIKU_OWNER', 'AUDITOR']);
    const bidRuns = h.f.runs.filter((r) => r.cmd.some((c) => c.endsWith('bid-hedera.ts')));
    expect(bidRuns.map((r) => r.cmd.slice(-6))).toEqual([
      ['HAIKU_OWNER', 'k1', '2.000000', '0.037500', '--api', FID],
      ['AUDITOR', 'k1', '1.500000', '0.031300', '--api', FID],
    ]);
    expect(bidRuns[0]!.cmd[1]).toBe('--env-file=/r/backend/.env');
    expect(h.logs.join('\n')).toContain('HAIKU_OWNER (demo agent owner) 0x2 bid 2.000000 USDC at max 0.037500/share: https://hashscan.io/testnet/transaction/1796.1');
    expect(h.f.runs.some((r) => r.cmd.some((c) => c.endsWith('bid-auction.ts')))).toBe(false);
  });

  test('refuses a Sepolia auction before any bid is sent', async () => {
    const h = harness({ [`${FID}/chapter/cases/k1/auction`]: data({ ...live, phase: 'CREATING', chainId: 11155111, currency: null }) }, {}, {}, hedera);
    h.cp.data.caseId = 'k1';
    h.cp.data.chapter = '11';
    await expect(h.stage('bids').run(h.ctx)).rejects.toThrow('created this auction on sepolia, but this run is --chain hedera');
    expect(h.f.runs).toEqual([]);
  });

  test('refuses a bidder that is not associated with USDC', async () => {
    const h = harness(
      { [`${FID}/chapter/cases/k1/auction`]: data(live), [`${FID}/chapter/cases/k1`]: decided },
      { 'bidder-status.ts': status(row('HAIKU_OWNER', { associated: false, usdc: '0.000000' }), row('AUDITOR')) },
      {},
      hedera,
    );
    h.cp.data.caseId = 'k1';
    h.cp.data.chapter = '11';
    await expect(h.stage('bids').run(h.ctx)).rejects.toThrow('HAIKU_OWNER 0.0.5 is not associated with USDC 0.0.429274');
    expect(h.f.runs.filter((r) => r.cmd.some((c) => c.endsWith('bid-hedera.ts')))).toEqual([]);
  });

  test('fundUsdc only checks: prints the association and faucet steps, then waits until funded', async () => {
    let polls = 0;
    const h = harness(
      {},
      { 'bidder-status.ts': () => (++polls < 3 ? status(row('HAIKU_OWNER', { associated: false, usdc: '0.000000' }), row('AUDITOR', { usdc: '1.000000' })) : status(row('HAIKU_OWNER'), row('AUDITOR'))) },
      {},
      hedera,
    );
    const out = await h.stage('fundUsdc').run(h.ctx);
    expect(out).toMatchObject({ status: 'done', data: { chain: 'hedera', bidders: { AUDITOR: { usdc: '20.000000' } } } });
    const log = h.logs.join('\n');
    expect(log).toContain('TokenAssociateTransaction for token 0.0.429274');
    expect(log).toContain('AUDITOR holds 1.000000 USDC, needs 5.000000');
    expect(log.match(/faucet\.circle\.com/g)?.length).toBe(2);
    expect(h.f.runs.every((r) => r.cmd.some((c) => c.endsWith('bidder-status.ts')))).toBe(true);
  });

  test('fundUsdc skips once the case is chapter 7', async () => {
    const h = harness({}, {}, {}, hedera);
    h.cp.data.chapter = '7';
    expect((await h.stage('fundUsdc').run(h.ctx)).status).toBe('skipped');
    expect(h.f.runs).toEqual([]);
  });

  test('waitAuctionSettled resolves EVM hashes to HashScan through the mirror', async () => {
    const h = harness(
      {
        [`${FID}/chapter/cases/k1/auction`]: data({
          ...live,
          phase: 'SETTLED',
          shares: '0x5',
          txs: { create: '0xc1' },
          result: { graduated: true, winner: '0x2', noWinnerReason: null, successorEvm: '0x2', proceedsUsdc: '3.000000', finalPriceUsdcPerShare: '0.03', sweepCurrencyTx: '0xs1', sweepTokensTx: null },
        }),
        'http://mirror/api/v1/contracts/results/0xc1': { timestamp: '1796.1' },
        'http://mirror/api/v1/contracts/results/0xs1': { timestamp: '1796.9' },
      },
      {},
      {},
      hedera,
    );
    h.cp.data.caseId = 'k1';
    h.cp.data.chapter = '11';
    expect((await h.stage('waitAuctionSettled').run(h.ctx)).status).toBe('done');
    const log = h.logs.join('\n');
    expect(log).toContain('auction https://hashscan.io/testnet/contract/0xa');
    expect(log).toContain('successor shares https://hashscan.io/testnet/contract/0x5');
    expect(log).toContain('create https://hashscan.io/testnet/transaction/1796.1');
    expect(log).toContain('sweepCurrency https://hashscan.io/testnet/transaction/1796.9');
    expect(log).not.toContain('etherscan');
  });

  test('preflight blocks a Hedera run while backend .env auctions on Sepolia, and trusts an existing auction', async () => {
    const up = {
      'http://desk/health': { ok: true, agent: DESK, ledgerTopicId: '0.0.1' },
      [`${FID}/health`]: { status: 'ok' },
      [`${FID}/chapter/enrollments/${DESK}`]: data({ id: 'e1', status: 'ACTIVE', ownerAccount: '0.0.10349727', agentId: '242', cases: [] }),
    };
    const sepoliaEnv = { '/r/backend/.env': 'CCA_VALIDATION_HOOK=0x00000000000000000000000000000000000000a1\nCCA_MIN_BID_MICRO=1000000\n' };
    const blocked = harness(up, {}, {}, hedera, sepoliaEnv);
    const pre = await preflight(blocked.env, blocked.cp);
    expect(pre.ready).toBe(false);
    expect(pre.lines.join('\n')).toContain('MISMATCH: backend .env auctions on sepolia, this run is --chain hedera');

    const withAuction = harness({ ...up, [`${FID}/chapter/cases/k1/auction`]: data(live) }, {}, {}, hedera, sepoliaEnv);
    withAuction.cp.data.caseId = 'k1';
    const ok = await preflight(withAuction.env, withAuction.cp);
    expect(ok.ready).toBe(true);
    expect(ok.lines.join('\n')).toContain('running backend auction LIVE on chainId 296: matches');

    withAuction.cp.data.chain = 'sepolia';
    expect((await preflight(withAuction.env, withAuction.cp)).lines.join('\n')).toContain('was started with --chain sepolia');
  });

  test('preflight prefers the running backend config on /health/ready over backend .env', async () => {
    const up = {
      'http://desk/health': { ok: true, agent: DESK, ledgerTopicId: '0.0.1' },
      [`${FID}/health`]: { status: 'ok' },
      [`${FID}/chapter/enrollments/${DESK}`]: data({ id: 'e1', status: 'ACTIVE', ownerAccount: '0.0.10349727', agentId: '242', cases: [] }),
    };
    const sepoliaEnv = { '/r/backend/.env': 'CCA_VALIDATION_HOOK=0x00000000000000000000000000000000000000a1\nCCA_MIN_BID_MICRO=1000000\n' };
    const auction = { ok: true, chain: 'hedera', chainId: 296, currency: { address: USDC, kind: 'USD_STABLE' }, validationHook: '0xa1', minBidMicro: '1000000', durationMinutes: 60 };
    const ready = harness({ ...up, [`${FID}/health/ready`]: data({ status: 'ready', auction }) }, {}, {}, hedera, sepoliaEnv);
    const ok = await preflight(ready.env, ready.cp);
    expect(ok.ready).toBe(true);
    expect(ok.lines.join('\n')).toContain(`running backend auctions on hedera (chainId 296), currency ${USDC} USD_STABLE`);
    expect(ok.lines.join('\n')).not.toContain('backend .env');

    // A 503 readiness carries the same body under error.details.
    const sepolia = harness(up, {}, {}, hedera, sepoliaEnv);
    sepolia.ctx.deps.http = async <T>(url: string) => {
      if (url === `${FID}/health/ready`) {
        const body = { success: false, error: { code: 'NOT_READY', message: 'down', details: { auction: { ...auction, chain: 'sepolia', chainId: 11155111 } } }, data: null };
        return { status: 503, body: body as T, text: '' };
      }
      const b = (up as Record<string, unknown>)[url];
      return { status: b ? 200 : 404, body: (b ?? null) as T, text: '' };
    };
    const bad = await preflight(sepolia.env, sepolia.cp);
    expect(bad.ready).toBe(false);
    expect(bad.lines.join('\n')).toContain('MISMATCH: running backend auctions on sepolia, this run is --chain hedera');

    const invalid = harness({ ...up, [`${FID}/health/ready`]: data({ auction: { ok: false, reason: 'CCA_HEDERA_VALIDATION_HOOK is required' } }) }, {}, {}, hedera);
    expect((await preflight(invalid.env, invalid.cp)).lines.join('\n')).toContain('running backend cannot create an auction: CCA_HEDERA_VALIDATION_HOOK is required');
  });
});
