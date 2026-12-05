import { join } from 'node:path';
import { auctionChainProblem, backendEnvChain, faucetSteps, fundingProblem, HEDERA_USDC, hashscanAt, hashscanContract, readinessChain, roleLabel, type BidderRow, type ReadyAuction } from './chain.ts';
import type { Config } from './config.ts';
import type { Deps } from './deps.ts';
import type { Checkpoint, RunCtx, Stage, StageName, StageOutcome } from './machine.ts';
import {
  bidSize,
  etherscanTx,
  fmtHbar,
  fmtUsd,
  goingConcern,
  microToUsdc,
  hashscanAccount,
  hashscanMessage,
  hashscanTx,
  lastJson,
  salesTo,
  tunnelUrl,
  usdcToMicro,
  type AuditView,
  type MirrorTx,
} from './math.ts';

export type Env = { cfg: Config; deps: Deps };
type Ctx = Env & RunCtx;

type DemoState = { agentId?: string; accounts?: Record<string, { accountId: string; evm: string; fundedBy?: string; fundTx?: string }> };
type Health = { ok: boolean; agent: string; ledgerTopicId: string };
type Books = { cashTinybars: string; payablesAtomic: string; prepaidLiabilityAtomic: string; runwayHours: number; freeAtomic: string };
type Enrollment = { id: string; status: string; ownerAccount: string | null; agentId: string; cases: { id: string; status: string; trigger: string; createdAt: string }[] };
type ClaimView = { claimant: string; source: string; cls: string | null; amountAtomic: string; asset: string; ruling: string | null; allowedAtomic: string | null; reasons: unknown; status: string };
type EventView = { type: string; hcsSeq: number | null; txId: string | null; payload: Record<string, unknown> | null; createdAt: string };
type CaseView = {
  id: string;
  account: string;
  status: string;
  chapter: string | null;
  trigger: string;
  estateAccount: string | null;
  claimsCloseAt: string | null;
  stalled: boolean;
  successorEvm: string | null;
  decision: { chapter: string; liquidationValueUsd: string; goingConcernValueUsd: string; auctionFloorUsd: string; supply: string; rationale: unknown; overrides: unknown } | null;
  closeResult: { phase?: string; outerId?: string; nft?: { agentId: string; from: string; to: string } | null; nftSkipped?: string | null } | null;
  claims: ClaimView[];
  events: EventView[];
  payouts: { account: string; role: string; usdcAtomic: string; tinybar: string; innerTxId: string | null; status: string | null }[];
  docketTopicId: string | null;
};
type AuctionView = {
  phase: string;
  chainId?: number;
  currency?: { address: string; symbol: string | null; decimals: number | null; kind: string } | null;
  auction: string | null;
  shares?: string | null;
  endBlock: string | null;
  floorUsdcPerShare: string | null;
  bids: number;
  latest: { block: string; priceUsdcPerShare: string; raisedUsdc: string } | null;
  result: {
    graduated: boolean;
    winner: string | null;
    noWinnerReason: string | null;
    successorEvm: string | null;
    proceedsUsdc: string;
    finalPriceUsdcPerShare: string | null;
    sweepCurrencyTx?: string | null;
    sweepTokensTx?: string | null;
  } | null;
  txs?: { create: string | null } | null;
};
type Tunnel = { proxyPid: number; cloudflaredPid: number | null; url: string | null; logOffset: number; startedAt: string; stoppedAt?: string };

const MIN = 60_000;
const PAST_CLAIMS = ['RULED', 'DECIDED', 'AUCTION', 'CONSENT', 'CLOSING', 'CLOSED'];

// Reads

const demoState = (c: Env): DemoState => JSON.parse(c.deps.readFile(join(c.cfg.deskHome, 'out', 'demo-state.json')) ?? '{}') as DemoState;
const faucetEvms = (c: Env): Record<string, string> =>
  Object.fromEntries(((JSON.parse(c.deps.readFile(join(c.cfg.deskHome, 'out', 'faucet-addresses.json')) ?? '[]') as { name: string; evm: string }[]).map((r) => [r.name, r.evm])));

async function getJson<T>(c: Env, url: string): Promise<T | null> {
  const r = await c.deps.http<T>(url);
  return r.status === 200 ? r.body : null;
}
const fid = async <T>(c: Env, path: string) => (await getJson<{ data: T }>(c, c.cfg.fiduciaryUrl + path))?.data ?? null;
const mirror = <T>(c: Env, path: string) => getJson<T>(c, c.cfg.mirrorUrl + path);
const health = (c: Env) => getJson<Health>(c, `${c.cfg.deskUrl}/health`);
const books = (c: Env) => getJson<Books>(c, `${c.cfg.deskUrl}/books`);

async function deskAccount(c: Ctx) {
  if (typeof c.cp.data.deskAccount === 'string') return c.cp.data.deskAccount;
  const h = await health(c);
  if (!h?.agent) throw new Error(`desk not answering at ${c.cfg.deskUrl}/health`);
  c.cp.data.deskAccount = h.agent;
  c.persist();
  return h.agent;
}

function caseId(c: Ctx) {
  const id = c.cp.data.caseId;
  if (typeof id !== 'string') throw new Error('no caseId in the checkpoint: run waitCase first');
  return id;
}

async function getCase(c: Env, id: string) {
  const k = await fid<CaseView>(c, `/chapter/cases/${encodeURIComponent(id)}`);
  if (!k) throw new Error(`case ${id} not found at ${c.cfg.fiduciaryUrl}`);
  return k;
}

/** Haiku sales from buyer to desk, counted on the mirror (survives crashes and reruns). */
async function salesCount(c: Env, buyer: string, desk: string) {
  let path: string | null = `/api/v1/transactions?account.id=${buyer}&transactiontype=CRYPTOTRANSFER&result=success&limit=100&order=desc`;
  let n = 0;
  for (let page = 0; path && page < 10; page++) {
    const r: { transactions: MirrorTx[]; links?: { next: string | null } } | null = await mirror(c, path);
    if (!r) break;
    n += salesTo(r.transactions, buyer, desk);
    path = r.links?.next ?? null;
  }
  return n;
}

// Subprocesses: secrets reach a child only through its own --env-file.

function deskScript(c: Ctx, script: string, args: string[], env: Record<string, string> = {}) {
  return c.deps.run(['bun', `--env-file=${c.cfg.deskEnvFile}`, `scripts/${script}`, ...args], {
    cwd: c.cfg.demoDir,
    env: { DESK_HOME: c.cfg.deskHome, ...env },
    signal: c.signal,
    prefix: `  | ${script}`,
  });
}

function backendScript(c: Ctx, script: string, args: string[], envFiles: string[], prefix = script) {
  return c.deps.run(['bun', ...envFiles.map((f) => `--env-file=${f}`), script, ...args], { cwd: c.cfg.backendDir, signal: c.signal, prefix: `  | ${prefix}` });
}

const ok = (code: number, what: string) => {
  if (code !== 0) throw new Error(`${what} exited with ${code}`);
};

// Polling

async function poll<T>(c: Ctx, everyMs: number, fn: () => Promise<T | null | undefined | false>): Promise<T> {
  for (;;) {
    const v = await fn().catch((e: unknown) => {
      if (c.signal.aborted) throw e;
      c.log(`poll error (retrying): ${(e as Error).message}`);
      return null;
    });
    if (v) return v;
    await c.deps.sleep(everyMs, c.signal);
  }
}

/** Logs a status line only when it changes. */
const onChange = (log: (m: string) => void) => {
  let last = '';
  return (m: string) => {
    if (m !== last) log(m);
    last = m;
  };
};

const timeout = (c: Env, name: StageName, d: number) => c.cfg.timeouts[name] ?? d;

// Stages

function fundBuyers(c: Env): Stage<Env> {
  const lookup = async (x: Env) => {
    const evms = { ...faucetEvms(x), ...Object.fromEntries(Object.entries(demoState(x).accounts ?? {}).map(([k, v]) => [k, v.evm])) };
    return Promise.all(
      x.cfg.buyers.map(async (name) => {
        const evm = evms[name];
        const a = evm ? await mirror<{ account: string; key: unknown }>(x, `/api/v1/accounts/${evm}`) : null;
        return { name, evm: evm ?? null, account: a?.account ?? null, hollow: a ? !a.key : null };
      }),
    );
  };
  const show = (rows: Awaited<ReturnType<typeof lookup>>) =>
    rows.map((r) => `${r.name} ${r.evm ?? '(no key yet: run setup step 2 once)'} ${r.account ? `${r.account}${r.hollow ? ' (hollow)' : ''}` : 'NOT FUNDED'}`).join('\n');
  return {
    name: 'fundBuyers',
    timeoutMs: timeout(c, 'fundBuyers', 240 * MIN),
    plan: `wait until ${c.cfg.buyers.join(', ')} exist on the mirror (fund them yourself at https://portal.hedera.com/faucet; never calls the faucet)`,
    inspect: async (x) => show(await lookup(x)),
    async run(x) {
      let printed = false;
      const rows = await poll(x, 20_000, async () => {
        const r = await lookup(x);
        if (r.some((b) => !b.evm)) throw new Error(`no key for ${r.filter((b) => !b.evm).map((b) => b.name).join(', ')}: run setup-demo.ts 2 with EXTRA_BUYERS once`);
        if (r.every((b) => b.account)) return r;
        if (!printed) x.log(`fund these EVM addresses at https://portal.hedera.com/faucet (about 30 HBAR each):\n${show(r.filter((b) => !b.account))}`);
        printed = true;
        return null;
      });
      x.log(show(rows));
      return { status: 'done', data: { accounts: Object.fromEntries(rows.map((r) => [r.name, r.account])) } };
    },
  };
}

function completeBuyers(c: Env): Stage<Env> {
  const missing = (x: Env) => x.cfg.buyers.filter((b) => !demoState(x).accounts?.[b]);
  return {
    name: 'completeBuyers',
    timeoutMs: timeout(c, 'completeBuyers', 10 * MIN),
    plan: 'setup-demo.ts step 2 with EXTRA_BUYERS: completes hollow accounts with a self-paid update and records the funding origin',
    inspect: async (x) => {
      const m = missing(x);
      return m.length ? `not in demo-state: ${m.join(', ')}` : 'all buyers recorded in demo-state';
    },
    async run(x) {
      if (!missing(x).length) return { status: 'skipped', note: 'already recorded' };
      // PORTAL_PAT blank: this step must never call the faucet.
      const r = await deskScript(x, 'setup-demo.ts', ['2'], { EXTRA_BUYERS: x.cfg.buyers.join(','), PORTAL_PAT: '' });
      ok(r.code, 'setup-demo.ts 2');
      const still = missing(x);
      if (still.length) throw new Error(`still unfunded or incomplete: ${still.join(', ')}`);
      const acc = demoState(x).accounts!;
      return { status: 'done', data: Object.fromEntries(x.cfg.buyers.map((b) => [b, acc[b]!.accountId])) };
    },
  };
}

function demand(c: Env): Stage<Env> {
  const counts = async (x: Ctx) => {
    const desk = await deskAccount(x);
    const acc = demoState(x).accounts ?? {};
    return Promise.all(x.cfg.buyers.map(async (b) => ({ buyer: b, account: acc[b]?.accountId ?? null, sales: acc[b] ? await salesCount(x, acc[b]!.accountId, desk) : 0 })));
  };
  const target = c.cfg.salesPerBuyer;
  return {
    name: 'demand',
    timeoutMs: timeout(c, 'demand', 90 * MIN),
    plan: `${target} paced haiku buys per buyer (buy-haikus.ts, about every ${c.cfg.everySec} s) = ${target * c.cfg.buyers.length} sales, about $${(target * c.cfg.buyers.length * 0.05).toFixed(2)}`,
    inspect: async (x) => (await counts(x)).map((r) => `${r.buyer} ${r.account ?? '(no account)'}: ${r.sales}/${target} sales`).join('\n'),
    async run(x) {
      const before = await counts(x);
      const todo = before.filter((r) => r.sales < target);
      if (todo.some((r) => !r.account)) throw new Error('buyers missing accounts: run completeBuyers');
      // Staggered starts so the buyers do not move in lockstep.
      await Promise.all(
        todo.map(async (r, i) => {
          await x.deps.sleep(Math.round((i * x.cfg.everySec * 1000) / Math.max(todo.length, 1)), x.signal);
          const res = await deskScript(x, 'buy-haikus.ts', [r.buyer, String(target - r.sales), String(x.cfg.everySec)]);
          if (res.code !== 0) x.log(`${r.buyer} buy-haikus exited ${res.code}`);
        }),
      );
      await x.deps.sleep(10_000, x.signal); // mirror lag
      const after = await counts(x);
      const total = after.reduce((s, r) => s + r.sales, 0);
      x.log(after.map((r) => `${r.buyer}: ${r.sales}/${target}`).join(', '));
      const short = after.filter((r) => r.sales < target);
      if (short.length) throw new Error(`short of target: ${short.map((r) => `${r.buyer} ${r.sales}/${target}`).join(', ')}; rerun to top up`);
      return { status: 'done', data: { sales: Object.fromEntries(after.map((r) => [r.buyer, r.sales])), totalSales: total } };
    },
  };
}

function payable(c: Env): Stage<Env> {
  const amount = BigInt(Math.round(c.cfg.payableHbar * 1e8));
  return {
    name: 'payable',
    timeoutMs: timeout(c, 'payable', 3 * MIN),
    plan: `book a ${c.cfg.payableHbar} HBAR Quill PAYABLE unless the desk already owes at least that (becomes a SUPPLIER claim)`,
    inspect: async (x) => {
      const b = await books(x);
      return b ? `desk payables ${fmtHbar(b.payablesAtomic)}, cash ${fmtHbar(b.cashTinybars)}, runway ${b.runwayHours} h` : 'desk /books unreachable';
    },
    async run(x) {
      const b = await books(x);
      if (!b) throw new Error('desk /books unreachable');
      if (BigInt(b.payablesAtomic) >= amount) return { status: 'skipped', note: `desk already owes ${fmtHbar(b.payablesAtomic)}` };
      const quill = demoState(x).accounts?.QUILL?.accountId;
      if (!quill) throw new Error('QUILL has no account in demo-state');
      const body = { supplier: quill, invoiceId: `e2e-${x.cfg.desk}-1`, amountTinybars: amount.toString(), memo: 'Quill kigo season-word lookups, month 1 (net 30)' };
      const r = await backendScript(x, join(x.cfg.e2eDir, 'desk-admin.ts'), ['/admin/payable', JSON.stringify(body)], [x.cfg.deskEnvFile], 'desk-admin');
      const out = lastJson<{ status: number; body: { hcsTxId?: string } }>(r.stdout);
      ok(r.code, 'desk-admin /admin/payable');
      if (out?.status === 409) return { status: 'skipped', note: 'invoice already booked' };
      if (out?.body?.hcsTxId) x.log(`PAYABLE on the desk ledger ${hashscanTx(out.body.hcsTxId)}`);
      return { status: 'done', data: { invoiceId: body.invoiceId, hcsTxId: out?.body?.hcsTxId ?? null } };
    },
  };
}

async function publicCheck(c: Env, url: string) {
  const haiku = await c.deps.http(`${url}/haiku`, { timeoutMs: 15_000 }).catch(() => null);
  const admin = await Promise.all(['/admin/heartbeat', '//Admin/heartbeat', '/%61dmin/heartbeat'].map((p) => c.deps.http(`${url}${p}`, { method: 'POST', timeoutMs: 15_000 }).catch(() => null)));
  // The proxy answers a bare "not found"; the desk itself would answer JSON.
  const adminBlocked = admin.every((r) => r?.status === 404 && r.text === 'not found');
  return { haiku402: haiku?.status === 402, adminBlocked, haikuStatus: haiku?.status ?? null };
}

function tunnel(c: Env): Stage<Env> {
  const alive = (x: Env, pid: number | null | undefined, marker: string) => !!pid && !!x.deps.procCommand(pid)?.includes(marker);
  return {
    name: 'tunnel',
    timeoutMs: timeout(c, 'tunnel', 5 * MIN),
    plan: `proxy :${c.cfg.proxyPort} -> desk :${c.cfg.deskPort} (blocks /admin) + cloudflared quick tunnel; wait for public 402 on /haiku and 404 on /admin`,
    inspect: async (x) => {
      const t = x.cp.data.tunnel as Tunnel | undefined;
      const cf = x.deps.which('cloudflared');
      const local = await x.deps.http(`http://127.0.0.1:${x.cfg.proxyPort}/health`, { timeoutMs: 2_000 }).catch(() => null);
      return [
        t ? `recorded ${t.url ?? '(no url)'} proxy ${t.proxyPid} ${alive(x, t.proxyPid, 'public-proxy') ? 'alive' : 'dead'}, cloudflared ${t.cloudflaredPid} ${alive(x, t.cloudflaredPid, 'cloudflared') ? 'alive' : 'dead'}${t.stoppedAt ? `, stopped ${t.stoppedAt}` : ''}` : 'no tunnel recorded',
        `port ${x.cfg.proxyPort}: ${local ? `in use (HTTP ${local.status})` : 'free'}`,
        cf ? `cloudflared ${cf}` : 'cloudflared NOT on PATH',
      ].join('\n');
    },
    async run(x) {
      let t = x.cp.data.tunnel as Tunnel | undefined;
      if (!(t && !t.stoppedAt && alive(x, t.proxyPid, 'public-proxy') && alive(x, t.cloudflaredPid, 'cloudflared'))) {
        if (!x.deps.which('cloudflared')) throw new Error('cloudflared not on PATH (brew install cloudflared)');
        const busy = await x.deps.http(`http://127.0.0.1:${x.cfg.proxyPort}/health`, { timeoutMs: 2_000 }).catch(() => null);
        if (busy) throw new Error(`port ${x.cfg.proxyPort} is already in use by something this run did not start; set E2E_PROXY_PORT`);
        const logOffset = x.deps.readFile(x.cfg.tunnelLog)?.length ?? 0;
        const proxyPid = x.deps.spawnDetached(['bun', '--no-env-file', join(x.cfg.e2eDir, 'public-proxy.ts'), String(x.cfg.deskPort), String(x.cfg.proxyPort)], { cwd: x.cfg.e2eDir, logFile: x.cfg.tunnelLog });
        t = { proxyPid, cloudflaredPid: null, url: null, logOffset, startedAt: new Date(x.deps.now()).toISOString() };
        x.cp.data.tunnel = t;
        x.persist();
        await poll(x, 1_000, async () => (await x.deps.http(`http://127.0.0.1:${x.cfg.proxyPort}/health`, { timeoutMs: 2_000 }).catch(() => null))?.status === 200);
        t.cloudflaredPid = x.deps.spawnDetached(['cloudflared', 'tunnel', '--no-autoupdate', '--url', `http://127.0.0.1:${x.cfg.proxyPort}`], { cwd: x.cfg.e2eDir, logFile: x.cfg.tunnelLog });
        x.persist();
        x.log(`proxy pid ${proxyPid}, cloudflared pid ${t.cloudflaredPid}, log ${x.cfg.tunnelLog}`);
      }
      const tt = t;
      if (!tt.url) {
        tt.url = await poll(x, 2_000, async () => tunnelUrl((x.deps.readFile(x.cfg.tunnelLog) ?? '').slice(tt.logOffset)));
        x.persist();
      }
      x.log(`public URL ${tt.url} (new hostnames can take about 60 s to resolve locally)`);
      const status = onChange(x.log);
      const check = await poll(x, 5_000, async () => {
        const r = await publicCheck(x, tt.url!);
        status(`public /haiku HTTP ${r.haikuStatus ?? 'unreachable'}, /admin blocked ${r.adminBlocked}`);
        return r.haiku402 && r.adminBlocked ? r : null;
      });
      return { status: 'done', data: { url: tt.url, endpoint: `${tt.url}/haiku`, ...check } };
    },
  };
}

function printAudit(log: (m: string) => void, v: AuditView & Record<string, unknown>) {
  const links = (v.links ?? {}) as Record<string, string | null>;
  log(`audit ${v.status}: opinion ${JSON.stringify(v.opinion ?? null).slice(0, 300)}`);
  log(`figures ${JSON.stringify(v.figures ?? null).slice(0, 600)}`);
  for (const f of (Array.isArray(v.findings) ? v.findings : []).slice(0, 12)) log(`finding: ${JSON.stringify(f).slice(0, 300)}`);
  for (const p of (v.payers ?? []).slice(0, 12)) log(`payer ${String(p.account)} ${String(p.class)} ${String(p.payments)} payments ${fmtUsd(BigInt(String(p.usdMicro ?? 0)))}`);
  if (v.testBuy) log(`test buy ${JSON.stringify(v.testBuy)}`);
  for (const [k, l] of Object.entries(links)) if (l) log(`${k}: ${l}`);
}

function audit(c: Env): Stage<Env> {
  const exclude = new Set([c.cfg.auditor, c.cfg.trustee]);
  return {
    name: 'audit',
    timeoutMs: timeout(c, 'audit', 20 * MIN),
    plan: `HAIKU_OWNER pays $1 for an audit of the desk with the public endpoint; abort if arm's-length going concern < ${fmtUsd(c.cfg.minGoingConcernMicro)}`,
    inspect: async (x) => {
      const id = x.cp.data.auditId as string | undefined;
      const agent = await getJson<{ did?: string }>(x, `${x.cfg.fiduciaryUrl}/.well-known/agent.json`);
      const native = agent?.did?.match(/nativeId=hedera:testnet:(0\.0\.\d+)/)?.[1];
      const lines = [`payee AUDITOR ${x.cfg.auditor}${native ? (native === x.cfg.auditor ? ' (matches agent.json)' : ` (agent.json says ${native}!)`) : ''}`];
      if (id) {
        const v = await fid<AuditView>(x, `/audit/${id}`);
        const g = v ? goingConcern(v, exclude) : null;
        lines.push(`audit ${id}: ${v?.status ?? 'not found'}${g ? `, arm's length ${fmtUsd(g.armsLengthMicro)} - costs ${fmtUsd(g.costsMicro)} = GC ${fmtUsd(g.goingConcernMicro)}` : ''}`);
      } else lines.push('no audit yet');
      return lines.join('\n');
    },
    async run(x) {
      const desk = await deskAccount(x);
      const url = (x.cp.data.tunnel as Tunnel | undefined)?.url;
      if (!url) throw new Error('no public URL: run the tunnel stage first');
      if (typeof x.cp.data.auditId !== 'string') {
        const e = await fid<Enrollment>(x, `/chapter/enrollments/${desk}`);
        if (!e?.ownerAccount) throw new Error(`no enrollment owner for ${desk}`);
        const h = await health(x);
        const agentId = demoState(x).agentId ?? e.agentId;
        const lastDemand = Date.parse(x.cp.stages.demand?.at ?? '');
        if (lastDemand && x.deps.now() - lastDemand < 60_000) await x.deps.sleep(60_000 - (x.deps.now() - lastDemand), x.signal); // let the mirror settle
        const args = [desk, '--payee', x.cfg.auditor, '--payer', e.ownerAccount, '--agent', agentId, '--endpoint', `${url}/haiku`, ...(h?.ledgerTopicId ? ['--topic', h.ledgerTopicId] : [])];
        const r = await backendScript(x, join(x.cfg.e2eDir, 'owner-audit.ts'), args, [x.cfg.deskEnvFile], 'owner-audit');
        const out = lastJson<{ auditId: string | null; settleTx: string | null; http: number }>(r.stdout);
        if (!out?.auditId) throw new Error(`audit not accepted (HTTP ${out?.http ?? '?'})`);
        x.cp.data.auditId = out.auditId;
        x.persist();
        if (out.settleTx) x.log(`fee ${hashscanTx(out.settleTx)}`);
      }
      const id = x.cp.data.auditId as string;
      const status = onChange(x.log);
      const v = await poll(x, 5_000, async () => {
        const a = await fid<AuditView & Record<string, unknown>>(x, `/audit/${id}`);
        status(`audit ${id} ${a?.status ?? 'not visible'}`);
        return a && ['done', 'untied', 'failed'].includes(String(a.status)) ? a : null;
      });
      printAudit(x.log, v);
      const g = goingConcern(v, exclude);
      x.log(`arm's length ${fmtUsd(g.armsLengthMicro)} from ${g.independentPayers} payers - costs ${fmtUsd(g.costsMicro)} = going concern ${fmtUsd(g.goingConcernMicro)}`);
      if (v.status !== 'done' || g.goingConcernMicro < x.cfg.minGoingConcernMicro) {
        // Next run pays for a fresh audit (after more demand).
        delete x.cp.data.auditId;
        x.persist();
        throw new Error(v.status !== 'done' ? `audit ${id} ended ${v.status}` : `going concern ${fmtUsd(g.goingConcernMicro)} below ${fmtUsd(x.cfg.minGoingConcernMicro)}: Chapter 11 would not be chosen; add demand and rerun --from demand`);
      }
      return { status: 'done', data: { auditId: id, goingConcernUsd: fmtUsd(g.goingConcernMicro), armsLengthUsd: fmtUsd(g.armsLengthMicro), costsUsd: fmtUsd(g.costsMicro) } };
    },
  };
}

function spendDown(c: Env): Stage<Env> {
  return {
    name: 'spendDown',
    timeoutMs: timeout(c, 'spendDown', 5 * MIN),
    plan: `POST /admin/spend-down${c.cfg.keepHbar ? ` keeping ${c.cfg.keepHbar} HBAR` : ''}: dividend to the owner, heartbeat, PETITION when runway < 12 h`,
    inspect: async (x) => {
      const b = await books(x);
      return b ? `cash ${fmtHbar(b.cashTinybars)}, free ${fmtHbar(b.freeAtomic)}, runway ${b.runwayHours} h` : 'desk /books unreachable';
    },
    async run(x) {
      const b = await books(x);
      if (b && b.runwayHours < 12) return { status: 'skipped', note: `runway already ${b.runwayHours} h` };
      const r = await backendScript(x, join(x.cfg.e2eDir, 'desk-admin.ts'), ['/admin/spend-down', JSON.stringify(x.cfg.keepHbar ? { keepHbar: x.cfg.keepHbar } : {})], [x.cfg.deskEnvFile], 'desk-admin');
      const out = lastJson<{ status: number; body: Record<string, unknown> }>(r.stdout);
      ok(r.code, 'desk-admin /admin/spend-down');
      if (out?.status === 409) return { status: 'skipped', note: 'nothing to spend down' };
      const body = out?.body ?? {};
      for (const k of ['dividendTxId', 'petitionTxId', 'ledgerTxId', 'heartbeatTxId']) if (typeof body[k] === 'string') x.log(`${k} ${hashscanTx(body[k] as string)}`);
      x.log(`runway now ${String(body.runwayHours)} h`);
      return { status: 'done', data: { dividendTxId: body.dividendTxId ?? null, petitionTxId: body.petitionTxId ?? null, runwayHours: body.runwayHours ?? null } };
    },
  };
}

function waitCase(c: Env): Stage<Env> {
  return {
    name: 'waitCase',
    timeoutMs: timeout(c, 'waitCase', 20 * MIN),
    plan: `poll ${c.cfg.fiduciaryUrl}/chapter/enrollments/<desk> until a case opens${c.cfg.coSign ? '; owner co-signs the PETITION (E2E_CO_SIGN=1)' : ''}`,
    inspect: async (x) => {
      const desk = await deskAccount(x);
      const e = await fid<Enrollment>(x, `/chapter/enrollments/${desk}`);
      if (!e) return `desk ${desk} not enrolled`;
      return `enrollment ${e.id} ${e.status}, owner ${e.ownerAccount}, cases: ${e.cases.map((k) => `${k.id} ${k.status}`).join(', ') || 'none'}${x.cp.data.caseId ? `\ncheckpoint case ${String(x.cp.data.caseId)}` : ''}`;
    },
    async run(x) {
      const desk = await deskAccount(x);
      // A CLOSED case only counts if it opened around this run's spend-down.
      const sd = Date.parse(x.cp.stages.spendDown?.at ?? '');
      const since = Number.isNaN(sd) ? Infinity : sd - 10 * MIN;
      const start = x.deps.now();
      let hinted = false;
      const k = await poll(x, 15_000, async () => {
        if (typeof x.cp.data.caseId === 'string') return { id: x.cp.data.caseId };
        const e = await fid<Enrollment>(x, `/chapter/enrollments/${desk}`);
        const found = e?.cases.find((k) => k.status !== 'CLOSED' || Date.parse(k.createdAt) >= since);
        if (found) return found;
        const waited = x.deps.now() - start;
        if (x.cfg.coSign && !x.cp.data.petitionConsent && waited > MIN) {
          const r = await deskScript(x, 'consent.ts', ['petition']);
          x.cp.data.petitionConsent = r.code === 0 ? (lastJson<{ txId?: string }>(r.stdout)?.txId ?? 'posted') : 'failed';
          x.persist();
        }
        if (!hinted && waited > 5 * MIN) {
          hinted = true;
          x.log(`no case yet (enrollment ${e?.status ?? '?'}). The watcher runs every 60 s; for a voluntary petition: DESK_HOME=${x.cfg.deskHome} bun --env-file=${x.cfg.deskEnvFile} scripts/consent.ts petition`);
        }
        return null;
      });
      x.cp.data.caseId = k.id;
      x.persist();
      const view = await getCase(x, k.id);
      x.log(`case ${view.id} ${view.status}, trigger ${view.trigger}${view.estateAccount ? `, estate ${hashscanAccount(view.estateAccount)}` : ''}`);
      return { status: 'done', data: { caseId: view.id, trigger: view.trigger, estate: view.estateAccount } };
    },
  };
}

function fakeClaim(c: Env): Stage<Env> {
  const amount = BigInt(Math.round(c.cfg.fakeClaimHbar * 1e8));
  return {
    name: 'fakeClaim',
    timeoutMs: timeout(c, 'fakeClaim', 15 * MIN),
    plan: `FAKE_CLAIMANT (owner-funded, related) files ${c.cfg.fakeClaimHbar} HBAR via file-claim.ts during CLAIMS ($0.02 fee)`,
    inspect: async (x) => {
      const fake = demoState(x).accounts?.FAKE_CLAIMANT?.accountId;
      const id = x.cp.data.caseId as string | undefined;
      return `FAKE_CLAIMANT ${fake ?? 'missing'}${id ? `, case ${id}` : ', no case yet'}`;
    },
    async run(x) {
      const id = caseId(x);
      const fake = demoState(x).accounts?.FAKE_CLAIMANT?.accountId;
      if (!fake) throw new Error('FAKE_CLAIMANT has no account in demo-state');
      const status = onChange(x.log);
      const k = await poll(x, 10_000, async () => {
        const v = await getCase(x, id);
        status(`case ${v.status}${v.claimsCloseAt ? `, claims close ${v.claimsCloseAt}` : ''}`);
        return v.status === 'CLAIMS' || PAST_CLAIMS.includes(v.status) ? v : null;
      });
      if (k.claims.some((cl) => cl.claimant === fake && cl.source === 'FILED') || x.cp.data.fakeClaimId) return { status: 'skipped', note: 'already filed' };
      if (k.status !== 'CLAIMS') return { status: 'skipped', note: `case already ${k.status}; claims window missed` };
      const r = await backendScript(x, 'scripts/file-claim.ts', ['FAKE_CLAIMANT', id, amount.toString(), '--note', x.cfg.fakeClaimNote], [x.cfg.backendEnvFile, x.cfg.deskEnvFile]);
      const out = lastJson<{ http: number; settle: { transaction?: string } | null; response: { data?: { claimId?: string } } }>(r.stdout);
      if (r.code !== 0 || !out?.response?.data?.claimId) throw new Error(`claim not filed (HTTP ${out?.http ?? '?'})`);
      x.cp.data.fakeClaimId = out.response.data.claimId;
      x.persist();
      if (out.settle?.transaction) x.log(`claim fee ${hashscanTx(out.settle.transaction)}`);
      return { status: 'done', data: { claimId: out.response.data.claimId, claimant: fake } };
    },
  };
}

function printDecision(log: (m: string) => void, k: CaseView) {
  const d = k.decision!;
  log(`CHAPTER ${d.chapter}: liquidation $${d.liquidationValueUsd}, going concern $${d.goingConcernValueUsd}, auction floor $${d.auctionFloorUsd} for ${d.supply} shares`);
  for (const r of Array.isArray(d.rationale) ? d.rationale : [d.rationale]) log(`rationale: ${String(r)}`);
  if (Array.isArray(d.overrides) && d.overrides.length) log(`guardrail overrides: ${d.overrides.join('; ')}`);
  for (const cl of k.claims) {
    const reason = Array.isArray(cl.reasons) ? String(cl.reasons[0] ?? '') : '';
    log(`claim ${cl.claimant} ${cl.source} ${cl.cls ?? '?'} ${cl.ruling ?? cl.status}: asked ${cl.amountAtomic} allowed ${cl.allowedAtomic ?? '-'} ${cl.asset}${reason ? ` (${reason.slice(0, 160)})` : ''}`);
  }
  const ev = k.events.find((e) => e.type === 'DECISION');
  if (ev?.hcsSeq != null && k.docketTopicId) log(`DECISION docket ${hashscanMessage(k.docketTopicId, ev.hcsSeq)}`);
}

function waitDecision(c: Env): Stage<Env> {
  return {
    name: 'waitDecision',
    timeoutMs: timeout(c, 'waitDecision', 40 * MIN),
    plan: 'wait for the claims window to close, rulings and the 7/11 decision; print chapter, floor, rationale',
    inspect: async (x) => {
      const id = x.cp.data.caseId as string | undefined;
      if (!id) return 'no case yet';
      const k = await getCase(x, id);
      return `case ${k.status}${k.decision ? `, chapter ${k.decision.chapter}, floor $${k.decision.auctionFloorUsd}` : ', no decision yet'}${k.stalled ? ' (STALLED: see backend logs)' : ''}`;
    },
    async run(x) {
      const id = caseId(x);
      const status = onChange(x.log);
      const k = await poll(x, 15_000, async () => {
        const v = await getCase(x, id);
        status(`case ${v.status}, ${v.claims.length} claims${v.stalled ? ', STALLED (backend logs)' : ''}`);
        return v.decision ? v : null;
      });
      printDecision(x.log, k);
      x.cp.data.chapter = k.decision!.chapter;
      x.persist();
      return { status: 'done', data: { chapter: k.decision!.chapter, auctionFloorUsd: k.decision!.auctionFloorUsd, goingConcernUsd: k.decision!.goingConcernValueUsd } };
    },
  };
}

const isChapter11 = (x: Ctx) => x.cp.data.chapter === '11';
const notEleven = (x: Ctx): StageOutcome => ({ status: 'skipped', note: `chapter ${String(x.cp.data.chapter ?? '?')}: no auction` });

async function bidderStatus(x: Env & { signal?: AbortSignal }) {
  const r = await x.deps.run(['bun', `--env-file=${x.cfg.backendEnvFile}`, join(x.cfg.e2eDir, 'bidder-status.ts'), '--chain', x.cfg.chain, ...x.cfg.bidders], {
    cwd: x.cfg.backendDir,
    signal: x.signal,
    prefix: '  | bidder-status',
  });
  return lastJson<{ bidders: BidderRow[] }>(r.stdout)?.bidders ?? [];
}

const showBidder = (b: BidderRow) =>
  b.error
    ? `${roleLabel(b.role)}: ${b.error}`
    : b.account !== undefined
      ? `${roleLabel(b.role)} ${b.account ?? 'NO ACCOUNT'} ${b.address}: ${b.usdc} USDC${b.associated ? '' : ' (NOT associated)'}, ${b.hbar} HBAR`
      : `${roleLabel(b.role)} ${b.address}: ${b.usdc} USDC, ${b.eth} ETH`;

function fundUsdc(c: Env): Stage<Env> {
  const need = c.cfg.fundUsdcMicro;
  const asset = c.cfg.chain === 'hedera' ? `USDC ${HEDERA_USDC.id} (associated) and HBAR gas` : 'Sepolia USDC and ETH gas';
  const gaps = (rows: BidderRow[], x: Env) => x.cfg.bidders.map((role) => ({ role, row: rows.find((r) => r.role === role), problem: fundingProblem(rows.find((r) => r.role === role), role, x.cfg.chain, need) }));
  return {
    name: 'fundUsdc',
    timeoutMs: timeout(c, 'fundUsdc', 180 * MIN),
    plan: `check that ${c.cfg.bidders.map(roleLabel).join(' and ')} each hold ${microToUsdc(need)} ${asset} on ${c.cfg.chain}; prints the Circle faucet steps, never calls a faucet or signs`,
    inspect: async (x) => {
      const g = gaps(await bidderStatus(x), x);
      return g.map((r) => `${r.row ? showBidder(r.row) : r.role}${r.problem ? `\n  short: ${r.problem}` : ', ready'}`).join('\n');
    },
    async run(x) {
      if (x.cp.data.chapter !== undefined && x.cp.data.chapter !== '11') return notEleven(x);
      const status = onChange(x.log);
      const g = await poll(x, 60_000, async () => {
        const rows = await bidderStatus(x);
        const g = gaps(rows, x);
        const short = g.filter((r) => r.problem);
        status(short.length ? `waiting for funding:\n${short.map((r) => r.problem).join('\n')}\n${faucetSteps(x.cfg.chain, short.map((r) => r.row ?? { role: r.role }))}` : 'all bidders funded');
        return short.length ? null : g;
      });
      for (const r of g) x.log(showBidder(r.row!));
      return { status: 'done', data: { chain: x.cfg.chain, bidders: Object.fromEntries(g.map((r) => [r.role, { address: r.row!.address, account: r.row!.account ?? null, usdc: r.row!.usdc }])) } };
    },
  };
}

/** Explorer link for an EVM tx: Etherscan on Sepolia, HashScan by consensus timestamp on Hedera (mirror lookup). */
async function evmTxLink(c: Env, hash: string) {
  if (c.cfg.chain === 'sepolia') return etherscanTx(hash);
  const r = await mirror<{ timestamp?: string }>(c, `/api/v1/contracts/results/${hash}`).catch(() => null);
  return r?.timestamp ? hashscanAt(r.timestamp) : `${c.cfg.mirrorUrl}/api/v1/contracts/results/${hash}`;
}

async function auctionLinks(c: Env, v: AuctionView) {
  const addr = (a: string) => (c.cfg.chain === 'hedera' ? hashscanContract(a) : `https://sepolia.etherscan.io/address/${a}`);
  const lines: string[] = [];
  if (v.auction) lines.push(`auction ${addr(v.auction)}`);
  if (v.shares) lines.push(`successor shares ${addr(v.shares)}`);
  for (const [label, h] of [['create', v.txs?.create], ['sweepCurrency', v.result?.sweepCurrencyTx], ['sweepUnsoldTokens', v.result?.sweepTokensTx]] as const) {
    if (h) lines.push(`${label} ${await evmTxLink(c, h)}`);
  }
  return lines;
}

/** Polls the auction route until `done`, refusing as soon as it shows a chain other than --chain. */
async function pollAuction(x: Ctx, id: string, everyMs: number, describe: (v: AuctionView | null) => string, done: (v: AuctionView) => boolean) {
  const status = onChange(x.log);
  const v = await poll(x, everyMs, async () => {
    const a = await fid<AuctionView>(x, `/chapter/cases/${id}/auction`);
    status(describe(a));
    return a && (done(a) || auctionChainProblem(a, x.cfg.chain)) ? a : null;
  });
  const bad = auctionChainProblem(v, x.cfg.chain);
  if (bad) throw new Error(bad);
  return v;
}

function bids(c: Env): Stage<Env> {
  const [a, b] = c.cfg.bidders.map(roleLabel);
  const via = c.cfg.chain === 'hedera' ? `bid-hedera.ts, Hedera USDC ${HEDERA_USDC.id}, exact approve` : 'bid-auction.ts, Sepolia USDC';
  return {
    name: 'bids',
    timeoutMs: timeout(c, 'bids', 30 * MIN),
    plan: `when the CCA is LIVE on ${c.cfg.chain}: ${a} bids ${c.cfg.bids[0].share} x floor total at max ${c.cfg.bids[0].price} x floor/share, then ${b} ${c.cfg.bids[1].share} x at ${c.cfg.bids[1].price} x (at least ${Number(c.cfg.minBidMicro) / 1e6} USDC each, ${via})`,
    inspect: async (x) => {
      const lines = (await bidderStatus(x)).map(showBidder);
      const id = x.cp.data.caseId as string | undefined;
      const v = id ? await fid<AuctionView>(x, `/chapter/cases/${id}/auction`) : null;
      if (v) lines.push(`auction ${v.phase} chainId ${v.chainId ?? '?'}: ${auctionChainProblem(v, x.cfg.chain) ?? `matches --chain ${x.cfg.chain}`}`);
      const placed = x.cp.data.bids as Record<string, unknown> | undefined;
      if (placed) lines.push(`placed: ${Object.keys(placed).join(', ')}`);
      return lines.join('\n');
    },
    async run(x) {
      if (!isChapter11(x)) return notEleven(x);
      const id = caseId(x);
      const a = await pollAuction(x, id, 15_000, (v) => `auction ${v?.phase ?? 'not created yet'}`, (v) => v.phase === 'LIVE' && !!v.floorUsdcPerShare);
      x.log(`auction ${a.auction} on ${x.cfg.chain} floor ${a.floorUsdcPerShare} USDC/share, ends block ${a.endBlock}`);
      const k = await getCase(x, id);
      const supply = Number(k.decision?.supply ?? 100);
      const placed = ((x.cp.data.bids as Record<string, unknown>) ??= {}) as Record<string, { bidTx: string; amountUsdc: string; maxPerShareUsdc: string; link?: string }>;
      const wallets = await bidderStatus(x);
      for (const [i, role] of x.cfg.bidders.entries()) {
        if (placed[role]) continue;
        const size = bidSize(a.floorUsdcPerShare!, supply, x.cfg.bids[i]!, x.cfg.minBidMicro);
        const short = fundingProblem(wallets.find((b) => b.role === role), role, x.cfg.chain, usdcToMicro(size.amountUsdc));
        if (short) throw new Error(short);
        const r =
          x.cfg.chain === 'hedera'
            ? await backendScript(x, join(x.cfg.e2eDir, 'bid-hedera.ts'), [role, id, size.amountUsdc, size.maxPerShareUsdc, '--api', x.cfg.fiduciaryUrl], [x.cfg.backendEnvFile], 'bid-hedera')
            : await backendScript(x, 'scripts/bid-auction.ts', [role, id, size.amountUsdc, size.maxPerShareUsdc], [x.cfg.backendEnvFile]);
        const out = lastJson<{ bidder: string; bidId: string; bidTx: string; hashscan?: string | null }>(r.stdout);
        if (r.code !== 0 || !out?.bidTx) throw new Error(`${role} bid failed`);
        const link = out.hashscan ?? (await evmTxLink(x, out.bidTx));
        placed[role] = { bidTx: out.bidTx, ...size, link };
        x.persist();
        x.log(`${roleLabel(role)} ${out.bidder} bid ${size.amountUsdc} USDC at max ${size.maxPerShareUsdc}/share: ${link}`);
      }
      return { status: 'done', data: { chain: x.cfg.chain, bids: placed } };
    },
  };
}

function waitAuctionSettled(c: Env): Stage<Env> {
  return {
    name: 'waitAuctionSettled',
    timeoutMs: timeout(c, 'waitAuctionSettled', 120 * MIN),
    plan: `poll the ${c.cfg.chain} auction until SETTLED; print winner, clearing price, proceeds and ${c.cfg.chain === 'hedera' ? 'HashScan' : 'Etherscan'} links`,
    inspect: async (x) => {
      const id = x.cp.data.caseId as string | undefined;
      if (!id) return 'no case yet';
      const v = await fid<AuctionView>(x, `/chapter/cases/${id}/auction`);
      if (!v) return 'no auction';
      const bad = auctionChainProblem(v, x.cfg.chain);
      return `auction ${v.phase}, ${v.bids} bids${v.latest ? `, price ${v.latest.priceUsdcPerShare}, raised ${v.latest.raisedUsdc}` : ''}${bad ? `\nMISMATCH: ${bad}` : ''}`;
    },
    async run(x) {
      if (!isChapter11(x)) return notEleven(x);
      const id = caseId(x);
      const v = await pollAuction(
        x,
        id,
        30_000,
        (a) => `auction ${a?.phase ?? '?'}, ${a?.bids ?? 0} bids${a?.latest ? `, block ${a.latest.block} price ${a.latest.priceUsdcPerShare} raised ${a.latest.raisedUsdc}` : ''}, ends ${a?.endBlock ?? '?'}`,
        (a) => a.phase === 'SETTLED',
      );
      const r = v.result;
      x.log(`SETTLED: graduated ${r?.graduated}, winner ${r?.winner ?? 'none'}${r?.noWinnerReason ? ` (${r.noWinnerReason})` : ''}, final ${r?.finalPriceUsdcPerShare ?? '?'} USDC/share, proceeds ${r?.proceedsUsdc ?? '0'} USDC`);
      for (const l of await auctionLinks(x, v)) x.log(l);
      return { status: 'done', data: { winner: r?.winner ?? null, proceedsUsdc: r?.proceedsUsdc ?? null, finalPrice: r?.finalPriceUsdcPerShare ?? null } };
    },
  };
}

function closeConsent(c: Env): Stage<Env> {
  return {
    name: 'closeConsent',
    timeoutMs: timeout(c, 'closeConsent', 30 * MIN),
    plan: 'if the trustee posts CONSENT_REQUEST, the owner approves it (consent.ts close, bound to the waterfall hash); done once the case is CLOSING or CLOSED',
    inspect: async (x) => {
      const id = x.cp.data.caseId as string | undefined;
      if (!id) return 'no case yet';
      const k = await getCase(x, id);
      return `case ${k.status}, CONSENT_REQUEST ${k.events.some((e) => e.type === 'CONSENT_REQUEST') ? 'posted' : 'none'}`;
    },
    async run(x) {
      const id = caseId(x);
      const status = onChange(x.log);
      const k = await poll(x, 15_000, async () => {
        const v = await getCase(x, id);
        status(`case ${v.status}`);
        if (v.status === 'CLOSING' || v.status === 'CLOSED') return v;
        const req = v.events.filter((e) => e.type === 'CONSENT_REQUEST').at(-1);
        if (req && x.cp.data.closeConsentFor !== req.hcsSeq) {
          if (req.hcsSeq != null && v.docketTopicId) x.log(`CONSENT_REQUEST ${hashscanMessage(v.docketTopicId, req.hcsSeq)}`);
          const r = await deskScript(x, 'consent.ts', ['close', id]);
          ok(r.code, 'consent.ts close');
          const out = lastJson<{ txId?: string; hashscan?: string }>(r.stdout);
          x.cp.data.closeConsentFor = req.hcsSeq;
          x.cp.data.closeConsentTx = out?.txId ?? null;
          x.persist();
          if (out?.hashscan) x.log(`owner CONSENT ${out.hashscan}`);
        }
        return null;
      });
      return { status: x.cp.data.closeConsentTx ? 'done' : 'skipped', note: x.cp.data.closeConsentTx ? 'owner consent posted' : `no consent requested (${k.status})` };
    },
  };
}

function printClose(log: (m: string) => void, k: CaseView, w: Record<string, unknown> | null) {
  const batch = (w?.batchTxId as string | undefined) ?? k.closeResult?.outerId;
  if (batch) log(`close batch ${hashscanTx(batch)}`);
  for (const p of k.payouts) log(`payout ${p.role} ${p.account}: ${fmtHbar(p.tinybar)}${p.usdcAtomic !== '0' ? ` + ${p.usdcAtomic} USDC atomic` : ''} ${p.status ?? ''}${p.innerTxId ? ` ${hashscanTx(p.innerTxId)}` : ''}`);
  const nft = k.closeResult?.nft;
  if (nft) log(`identity NFT agent ${nft.agentId}: ${nft.from} -> ${nft.to}`);
  else if (k.closeResult?.nftSkipped) log(`identity NFT not moved: ${k.closeResult.nftSkipped}`);
  if (k.estateAccount) log(`estate ${hashscanAccount(k.estateAccount)}`);
  for (const e of k.events) log(`docket ${e.type}${e.hcsSeq != null && k.docketTopicId ? ` ${hashscanMessage(k.docketTopicId, e.hcsSeq)}` : ''}`);
}

function waitClosed(c: Env): Stage<Env> {
  return {
    name: 'waitClosed',
    timeoutMs: timeout(c, 'waitClosed', 30 * MIN),
    plan: 'wait for CLOSED (HIP-551 batch: payouts + identity transfer); print payouts, NFT, docket and HashScan links',
    inspect: async (x) => {
      const id = x.cp.data.caseId as string | undefined;
      if (!id) return 'no case yet';
      const k = await getCase(x, id);
      return `case ${k.status}${k.closeResult?.phase ? `, close ${k.closeResult.phase}` : ''}`;
    },
    async run(x) {
      const id = caseId(x);
      const status = onChange(x.log);
      const k = await poll(x, 15_000, async () => {
        const v = await getCase(x, id);
        status(`case ${v.status}${v.closeResult?.phase ? `, close ${v.closeResult.phase}` : ''}${v.stalled ? ', STALLED (backend logs)' : ''}`);
        return v.status === 'CLOSED' && v.closeResult?.phase === 'DONE' ? v : null;
      });
      const w = await fid<Record<string, unknown>>(x, `/chapter/cases/${id}/waterfall`);
      printClose(x.log, k, w);
      // The close batch is always on Hedera; on a Hedera CCA the auction, shares and sweeps link to HashScan too.
      const a = x.cfg.chain === 'hedera' && isChapter11(x) ? await fid<AuctionView>(x, `/chapter/cases/${id}/auction`) : null;
      if (a) for (const l of await auctionLinks(x, a)) x.log(l);
      return { status: 'done', data: { batchTxId: (w?.batchTxId as string | undefined) ?? null, payouts: k.payouts.length, nftTo: k.closeResult?.nft?.to ?? null } };
    },
  };
}

function teardown(c: Env): Stage<Env> {
  return {
    name: 'teardown',
    timeoutMs: timeout(c, 'teardown', 1 * MIN),
    plan: 'stop the cloudflared tunnel and the proxy this run started',
    inspect: async (x) => {
      const t = x.cp.data.tunnel as Tunnel | undefined;
      return t ? `proxy ${t.proxyPid}, cloudflared ${t.cloudflaredPid ?? '-'}${t.stoppedAt ? `, stopped ${t.stoppedAt}` : ''}` : 'nothing to stop';
    },
    async run(x) {
      const t = x.cp.data.tunnel as Tunnel | undefined;
      if (!t) return { status: 'skipped', note: 'no tunnel recorded' };
      // Only kill pids that still run the command this run started; pids get reused.
      for (const [pid, marker] of [[t.cloudflaredPid, 'cloudflared'], [t.proxyPid, 'public-proxy']] as const) {
        if (pid && x.deps.procCommand(pid)?.includes(marker)) {
          x.deps.kill(pid);
          x.log(`stopped ${marker} ${pid}`);
        }
      }
      t.stoppedAt = new Date(x.deps.now()).toISOString();
      x.persist();
      return { status: 'done' };
    },
  };
}

export function buildStages(c: Env): Stage<Env>[] {
  return [fundBuyers, fundUsdc, completeBuyers, demand, payable, tunnel, audit, spendDown, waitCase, fakeClaim, waitDecision, bids, waitAuctionSettled, closeConsent, waitClosed, teardown].map((f) => f(c));
}

/** Read-only checks printed before any run; `cp` adds the chain check of an auction the case already has. */
export async function preflight(c: Env, cp?: Checkpoint) {
  const lines: string[] = [];
  const h = await health(c).catch(() => null);
  lines.push(h ? `desk ${h.agent} up at ${c.cfg.deskUrl}, ledger ${h.ledgerTopicId}` : `desk DOWN at ${c.cfg.deskUrl}`);
  const fidUp = await c.deps.http(`${c.cfg.fiduciaryUrl}/health`, { timeoutMs: 5_000 }).catch(() => null);
  lines.push(fidUp ? `Fiduciary ${c.cfg.fiduciaryUrl} HTTP ${fidUp.status}` : `Fiduciary DOWN at ${c.cfg.fiduciaryUrl}`);
  const e = h ? await fid<Enrollment>(c, `/chapter/enrollments/${h.agent}`).catch(() => null) : null;
  lines.push(e ? `enrollment ${e.id} ${e.status}, agent ${e.agentId}, owner ${e.ownerAccount}` : 'no enrollment found');
  const chain = await chainCheck(c, cp);
  lines.push(...chain.lines);
  const ready = !!h && !!fidUp && fidUp.status < 500 && !!e && ['ACTIVE', 'NOTICE', 'IN_CASE'].includes(e.status) && !chain.problem;
  return { ready, lines };
}

/**
 * Prefers the case's existing auction (chainId), then the running backend's config on /health/ready, then backend/.env
 * for older backends without that field; any mismatch blocks the run.
 */
async function chainCheck(c: Env, cp?: Checkpoint) {
  const lines = [`auction chain --chain ${c.cfg.chain}${c.cfg.chain === 'hedera' ? ` (USDC ${HEDERA_USDC.id})` : ''}, bidders ${c.cfg.bidders.map(roleLabel).join(', ')}`];
  if (typeof cp?.data.chain === 'string' && cp.data.chain !== c.cfg.chain) {
    const problem = `checkpoint ${c.cfg.outFile} was started with --chain ${cp.data.chain}`;
    return { lines: [...lines, `MISMATCH: ${problem}`], problem };
  }
  const id = typeof cp?.data.caseId === 'string' ? cp.data.caseId : null;
  const v = id ? await fid<AuctionView>(c, `/chapter/cases/${encodeURIComponent(id)}/auction`).catch(() => null) : null;
  if (v) {
    const problem = auctionChainProblem(v, c.cfg.chain);
    return { lines: [...lines, problem ? `MISMATCH: ${problem}` : `running backend auction ${v.phase} on chainId ${v.chainId}: matches`], problem };
  }
  // /health/ready answers 503 with the same body under error.details when a critical dependency is down.
  const ready = await c.deps.http<{ data?: { auction?: ReadyAuction } | null; error?: { details?: { auction?: ReadyAuction } } }>(`${c.cfg.fiduciaryUrl}/health/ready`, { timeoutMs: 10_000 }).catch(() => null);
  const live = ready?.body?.data?.auction ?? ready?.body?.error?.details?.auction;
  const r = live ? readinessChain(live, c.cfg.chain) : backendEnvChain(c.deps.readFile(c.cfg.backendEnvFile), c.cfg.chain);
  const source = live ? '' : ' (from backend .env: /health/ready has no auction field)';
  lines.push(`${r.line}${source}${r.problem ? `\nMISMATCH: ${r.problem}` : ' (no auction yet; the bids stage re-checks the auction route)'}`);
  return { lines, problem: r.problem };
}
