// Spec 05 AI evals: 10 synthetic claims and 3 decisions through the real adjudicate() and decide() with Groq.
// Usage (from repo root or backend/): bun backend/evals/run.ts [--runs 3] [--only c01,d02] [--pace-ms 15000] [--offline] [--no-write]
// --offline swaps Groq for an echo of the expected answers to check fixtures and plumbing; no tokens spent.
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { config } from 'dotenv';
import { CLAIMS, DECISIONS } from './cases.ts';
import { modelAgreed, scoreDecision, scoreRuling, type DecisionOutput, type RulingOutput, type Score } from './score.ts';

config({ path: join(import.meta.dir, '../.env'), quiet: true });
const { installHarness, expectedJudge } = await import('./harness.ts');

const { values: args } = parseArgs({
  options: {
    runs: { type: 'string', default: '1' },
    only: { type: 'string' },
    'pace-ms': { type: 'string' },
    offline: { type: 'boolean', default: false },
    'no-write': { type: 'boolean', default: false },
  },
});
const runs = Math.max(1, Math.min(5, Number(args.runs) || 1));
// Groq free tier is 8k tokens/min and one ruling is ~2-4k tokens with reasoning; pace between calls.
const paceMs = Number(args['pace-ms'] ?? (args.offline ? 0 : 15_000));
const only = args.only ? new Set(args.only.split(',').map((s) => s.trim())) : null;
const pick = <T extends { id: string }>(xs: T[]) => xs.filter((x) => !only || [...only].some((o) => x.id.startsWith(o)));

const h = await installHarness(args.offline ? expectedJudge : undefined);
type Row = { run: number; id: string; kind: 'ruling' | 'decision'; expected: string; got: string; pass: boolean; modelClean: boolean; misses: string[]; overrides: string[]; why: string[]; ms: number };
const rows: Row[] = [];
const started = new Date().toISOString();

const errText = (e: unknown) => (e instanceof Error ? e.message : String(e));
let first = true;
const pace = async () => {
  if (!first && paceMs > 0) await Bun.sleep(paceMs);
  first = false;
};

try {
  for (let run = 1; run <= runs; run++) {
    for (const c of pick(CLAIMS)) {
      await pace();
      const t0 = Date.now();
      let out: RulingOutput;
      let why: string[] = [];
      try {
        const a = await h.ruleClaim(c);
        out = a.status === 'RULED' ? { status: 'RULED', ...a.ruling } : { status: 'MANUAL', error: a.error };
        why = a.status === 'RULED' ? a.ruling.reasons.slice(0, 3) : [a.error];
      } catch (e) {
        out = { status: 'ERROR', error: errText(e) };
      }
      const s: Score = scoreRuling(c, out);
      const overrides = out.status === 'RULED' ? out.overrides : [];
      rows.push({
        run,
        id: c.id,
        kind: 'ruling',
        expected: `${c.expected.verdict} ${c.expected.allowedAtomic} ${c.expected.cls ?? '*'}`,
        got: out.status === 'RULED' ? `${out.verdict} ${out.allowedAtomic} ${out.cls}` : out.status,
        pass: s.pass,
        modelClean: s.pass && overrides.length === 0,
        misses: s.misses,
        overrides,
        why,
        ms: Date.now() - t0,
      });
      console.log(`run ${run} ${c.id} ${s.pass ? 'PASS' : 'FAIL'}${s.misses.length ? ` (${s.misses.join('; ')}) why: ${why.join(' | ').slice(0, 400)}` : ''}`);
    }
    for (const c of pick(DECISIONS)) {
      await pace();
      const t0 = Date.now();
      let out: DecisionOutput;
      let why: string[] = [];
      try {
        const o = await h.decideCase(c);
        out = { status: 'DECIDED', ...o.decision };
        why = o.decision.rationale.slice(0, 3);
      } catch (e) {
        out = { status: 'ERROR', error: errText(e) };
      }
      const s = scoreDecision(c, out);
      const overrides = out.status === 'DECIDED' ? out.overrides : [];
      rows.push({
        run,
        id: c.id,
        kind: 'decision',
        expected: `ch${c.expected.chapter} liq ${c.expected.liquidationValueUsd} gc ${c.expected.goingConcernValueUsd}`,
        got: out.status === 'DECIDED' ? `ch${out.chapter} liq ${out.liquidationValueUsd} gc ${out.goingConcernValueUsd} floor ${out.auctionFloorUsd}` : out.status,
        pass: s.pass,
        modelClean: s.pass && modelAgreed(overrides),
        misses: s.misses,
        overrides,
        why,
        ms: Date.now() - t0,
      });
      console.log(`run ${run} ${c.id} ${s.pass ? 'PASS' : 'FAIL'}${s.misses.length ? ` (${s.misses.join('; ')}) why: ${why.join(' | ').slice(0, 400)}` : ''}`);
    }
  }
} finally {
  h.closeOperators();
}

const passed = rows.filter((r) => r.pass).length;
const perRun = Array.from({ length: runs }, (_, i) => {
  const r = rows.filter((x) => x.run === i + 1);
  return { run: i + 1, passed: r.filter((x) => x.pass).length, total: r.length };
});
console.log('');
console.table(rows.map((r) => ({ run: r.run, case: r.id, expected: r.expected, got: r.got, result: r.pass ? 'PASS' : 'FAIL', modelClean: r.modelClean, overrides: r.overrides.length, ms: r.ms })));
const summary = { model: args.offline ? 'offline-echo' : h.model, startedAt: started, finishedAt: new Date().toISOString(), runs, passed, total: rows.length, passRate: rows.length ? passed / rows.length : 0, perRun, allRunsPerfect: perRun.every((p) => p.passed === p.total) };
console.log(JSON.stringify(summary));
if (!args['no-write']) writeFileSync(join(import.meta.dir, args.offline ? 'results.offline.json' : 'results.json'), `${JSON.stringify({ summary, rows }, null, 2)}\n`);
process.exit(passed === rows.length ? 0 : 1);
