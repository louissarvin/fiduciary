import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';

export const STAGES = [
  'fundBuyers',
  'fundUsdc',
  'completeBuyers',
  'demand',
  'payable',
  'tunnel',
  'audit',
  'spendDown',
  'waitCase',
  'fakeClaim',
  'waitDecision',
  'bids',
  'waitAuctionSettled',
  'closeConsent',
  'waitClosed',
  'teardown',
] as const;
export type StageName = (typeof STAGES)[number];

export type StageRecord = { status: 'done' | 'skipped' | 'failed'; at: string; data?: Record<string, unknown>; error?: string };
export type Checkpoint = {
  version: 1;
  desk: string;
  createdAt: string;
  updatedAt: string;
  /** Cross-stage facts: caseId, auditId, tunnel, chapter. */
  data: Record<string, unknown>;
  stages: Partial<Record<StageName, StageRecord>>;
};

export type StageOutcome = { status: 'done' | 'skipped'; data?: Record<string, unknown>; note?: string };
export type RunCtx = { cp: Checkpoint; persist: () => void; log: (msg: string) => void; signal: AbortSignal };
export type Stage<C> = {
  name: StageName;
  timeoutMs: number;
  plan: string;
  /** Read-only view of the world for --dry-run; must send nothing. */
  inspect: (ctx: C & RunCtx) => Promise<string>;
  run: (ctx: C & RunCtx) => Promise<StageOutcome>;
};

export const isStage = (s: string): s is StageName => (STAGES as readonly string[]).includes(s);

export function newCheckpoint(desk: string, at: string): Checkpoint {
  return { version: 1, desk, createdAt: at, updatedAt: at, data: {}, stages: {} };
}

export function loadCheckpoint(path: string, desk: string, at: string): Checkpoint {
  if (!existsSync(path)) return newCheckpoint(desk, at);
  const cp = JSON.parse(readFileSync(path, 'utf8')) as Checkpoint;
  if (cp.version !== 1 || cp.desk !== desk) throw new Error(`${path} belongs to ${cp.desk ?? 'another version'}, not ${desk}`);
  cp.data ??= {};
  cp.stages ??= {};
  return cp;
}

/** Write to a temp file then rename, so a crash never leaves half a checkpoint. */
export function saveCheckpoint(path: string, cp: Checkpoint, at: string) {
  cp.updatedAt = at;
  mkdirSync(dirname(path), { recursive: true });
  const tmp = `${path}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(cp, (_k, v) => (typeof v === 'bigint' ? v.toString() : v), 2)}\n`);
  renameSync(tmp, path);
}

export type Selection = { from?: string; only?: string };

/** Stages to visit, in order. --only and --from are exclusive. */
export function selectStages(sel: Selection): StageName[] {
  if (sel.from && sel.only) throw new Error('use --from or --only, not both');
  const name = sel.only ?? sel.from;
  if (name !== undefined && !isStage(name)) throw new Error(`unknown stage "${name}"; stages: ${STAGES.join(', ')}`);
  if (sel.only) return [sel.only as StageName];
  return sel.from ? STAGES.slice(STAGES.indexOf(sel.from as StageName)) : [...STAGES];
}

const isDone = (r: StageRecord | undefined) => r?.status === 'done' || r?.status === 'skipped';

export class StageTimeout extends Error {}

/** Runs fn with an abort signal that fires after ms; rejects with StageTimeout. */
export async function withTimeout<T>(ms: number, parent: AbortSignal | undefined, fn: (signal: AbortSignal) => Promise<T>): Promise<T> {
  const ac = new AbortController();
  const onParent = () => ac.abort(parent?.reason);
  parent?.addEventListener('abort', onParent, { once: true });
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_r, reject) => {
    timer = setTimeout(() => {
      const e = new StageTimeout(`timed out after ${Math.round(ms / 1000)} s`);
      ac.abort(e);
      reject(e);
    }, ms);
  });
  try {
    return await Promise.race([fn(ac.signal), timeout]);
  } finally {
    clearTimeout(timer);
    parent?.removeEventListener('abort', onParent);
  }
}

export type RunOptions<C> = {
  stages: Stage<C>[];
  selection: Selection;
  cp: Checkpoint;
  save: (cp: Checkpoint) => void;
  ctx: C;
  log: (msg: string) => void;
  now: () => string;
  signal?: AbortSignal;
};

/**
 * Visits the selected stages in order. A stage already done is skipped unless it is the one named by
 * --from or --only. Stops at the first failure and records it, so the next run resumes there.
 */
export async function runStages<C>(o: RunOptions<C>): Promise<{ ok: boolean; failed?: StageName; ran: StageName[] }> {
  const names = selectStages(o.selection);
  const named = o.selection.only ?? o.selection.from;
  const byName = new Map(o.stages.map((s) => [s.name, s]));
  const ran: StageName[] = [];
  const persist = () => o.save(o.cp);
  for (const name of names) {
    const stage = byName.get(name);
    if (!stage) throw new Error(`stage ${name} has no implementation`);
    const prev = o.cp.stages[name];
    if (isDone(prev) && name !== named) {
      o.log(`[${name}] already ${prev!.status} at ${prev!.at}`);
      continue;
    }
    o.log(`[${name}] start: ${stage.plan}`);
    try {
      const out = await withTimeout(stage.timeoutMs, o.signal, (signal) => stage.run({ ...o.ctx, cp: o.cp, persist, log: (m) => o.log(`[${name}] ${m}`), signal }));
      o.cp.stages[name] = { status: out.status, at: o.now(), ...(out.data && { data: out.data }) };
      persist();
      ran.push(name);
      o.log(`[${name}] ${out.status}${out.note ? `: ${out.note}` : ''}`);
    } catch (e) {
      o.cp.stages[name] = { status: 'failed', at: o.now(), error: (e as Error).message.slice(0, 500), ...(prev?.data && { data: prev.data }) };
      persist();
      o.log(`[${name}] FAILED: ${(e as Error).message}`);
      return { ok: false, failed: name, ran };
    }
  }
  return { ok: true, ran };
}

/** Prints the plan, the checkpoint and what each stage sees right now. Calls only inspect(). */
export async function dryRun<C>(o: Omit<RunOptions<C>, 'save'>): Promise<void> {
  const names = selectStages(o.selection);
  const byName = new Map(o.stages.map((s) => [s.name, s]));
  const signal = o.signal ?? new AbortController().signal;
  for (const name of names) {
    const stage = byName.get(name)!;
    const rec = o.cp.stages[name];
    const status = rec ? `${rec.status} at ${rec.at}${rec.error ? ` (${rec.error})` : ''}` : 'pending';
    let seen: string;
    try {
      seen = await withTimeout(60_000, signal, (s) => stage.inspect({ ...o.ctx, cp: o.cp, persist: () => undefined, log: o.log, signal: s }));
    } catch (e) {
      seen = `cannot inspect: ${(e as Error).message}`;
    }
    o.log(`[${name}] ${status}, timeout ${Math.round(stage.timeoutMs / 60_000)} min\n    plan:  ${stage.plan}\n    state: ${seen.replace(/\n/g, '\n           ')}`);
  }
}
