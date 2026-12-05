// Full Fiduciary Chapter case on testnet, resumable, with a JSON checkpoint per desk (scripts/out/e2e-<desk>.json).
// Usage (from backend/): bun --no-env-file scripts/e2e-case.ts <desk> [--chain sepolia|hedera] [--dry-run] [--from <stage> | --only <stage>] [--port <deskPort>]
// --chain names where the case's CCA must run; the backend chooses it (its CCA_CHAIN), this runner refuses a mismatch.
// <desk> is an instance under demo-agent/instances. This process holds no keys: every paying step is a child
// script that loads its own --env-file (desk .env and/or backend .env). Knobs are E2E_* env vars (see demo-agent/README.md).
import { loadConfig } from './e2e/config.ts';
import { realDeps } from './e2e/deps.ts';
import { dryRun, loadCheckpoint, runStages, saveCheckpoint, STAGES } from './e2e/machine.ts';
import { buildStages, preflight, type Env } from './e2e/stages.ts';

const argv = process.argv.slice(2);
const flag = (n: string) => {
  const i = argv.indexOf(`--${n}`);
  return i >= 0 ? argv[i + 1] : undefined;
};
const desk = argv[0];
if (!desk || desk.startsWith('--')) {
  console.error(`usage: bun --no-env-file scripts/e2e-case.ts <desk> [--chain sepolia|hedera] [--dry-run] [--from <stage> | --only <stage>] [--port <deskPort>]\nstages: ${STAGES.join(', ')}`);
  process.exit(1);
}
const dry = argv.includes('--dry-run');
const selection = { from: flag('from'), only: flag('only') };
const log = (m: string) => console.log(`${new Date().toISOString().slice(11, 19)} ${m}`);
const now = () => new Date().toISOString();

const cfg = loadConfig(desk, process.env, flag('port'), argv.includes('--chain') ? (flag('chain') ?? '') : undefined);
if (Object.keys(process.env).some((k) => k.endsWith('_PRIVATE_KEY'))) log('note: keys are loaded in this process (run with --no-env-file); children never inherit them');
const env: Env = { cfg, deps: realDeps };
const cp = loadCheckpoint(cfg.outFile, desk, now());

log(`desk ${desk} (${cfg.deskHome}) on ${cfg.chain}, checkpoint ${cfg.outFile}${dry ? ', DRY RUN: nothing is sent' : ''}`);
const pre = await preflight(env, cp);
for (const l of pre.lines) log(`preflight: ${l}`);

const stages = buildStages(env);
if (dry) {
  await dryRun({ stages, selection, cp, ctx: env, log, now });
  process.exit(0);
}
if (!pre.ready) {
  log('preflight failed: desk and Fiduciary must be up, the desk enrolled, and the backend auctioning on --chain');
  process.exit(1);
}
cp.data.chain = cfg.chain;

const ac = new AbortController();
process.on('SIGINT', () => {
  log('interrupted: saving checkpoint; rerun the same command to resume');
  ac.abort(new Error('interrupted'));
});
const r = await runStages({ stages, selection, cp, save: (c) => saveCheckpoint(cfg.outFile, c, now()), ctx: env, log, now, signal: ac.signal });
log(r.ok ? `finished: ${r.ran.join(', ') || 'nothing to do'}` : `stopped at ${r.failed}; fix and rerun (resumes there), or --from <stage>`);
process.exit(r.ok ? 0 : 1);
