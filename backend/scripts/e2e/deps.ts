import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, openSync, readFileSync } from 'node:fs';
import { dirname } from 'node:path';

export type HttpResult<T> = { status: number; body: T | null; text: string };
export type RunResult = { code: number; stdout: string; stderr: string };
export type RunOpts = { cwd: string; env?: Record<string, string>; signal?: AbortSignal; prefix?: string };

export type Deps = {
  http: <T = unknown>(url: string, init?: { method?: string; timeoutMs?: number }) => Promise<HttpResult<T>>;
  /** Child gets only PATH/HOME/TMPDIR plus `env`: secrets come from its own --env-file, never from this process. */
  run: (cmd: string[], o: RunOpts) => Promise<RunResult>;
  spawnDetached: (cmd: string[], o: { cwd: string; logFile: string }) => number;
  /** Command line of a live pid, or null. */
  procCommand: (pid: number) => string | null;
  kill: (pid: number) => void;
  which: (bin: string) => string | null;
  readFile: (path: string) => string | null;
  sleep: (ms: number, signal?: AbortSignal) => Promise<void>;
  now: () => number;
};

const baseEnv = () =>
  Object.fromEntries(['PATH', 'HOME', 'TMPDIR', 'LANG', 'USER'].flatMap((k) => (process.env[k] ? [[k, process.env[k]!]] : []))) as Record<string, string>;

export function sleep(ms: number, signal?: AbortSignal) {
  return new Promise<void>((resolve, reject) => {
    if (signal?.aborted) return reject(signal.reason);
    const t = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(t);
      reject(signal!.reason);
    };
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

export const realDeps: Deps = {
  async http<T>(url: string, init: { method?: string; timeoutMs?: number } = {}) {
    const res = await fetch(url, { method: init.method ?? 'GET', redirect: 'manual', signal: AbortSignal.timeout(init.timeoutMs ?? 15_000) });
    const text = await res.text();
    let body: T | null = null;
    try {
      body = JSON.parse(text) as T;
    } catch {
      body = null;
    }
    return { status: res.status, body, text };
  },

  async run(cmd, o) {
    const proc = Bun.spawn(cmd, { cwd: o.cwd, env: { ...baseEnv(), ...o.env }, stdout: 'pipe', stderr: 'pipe' });
    const kill = () => proc.kill();
    o.signal?.addEventListener('abort', kill, { once: true });
    const pump = async (stream: ReadableStream<Uint8Array>, sink: (s: string) => void) => {
      let all = '';
      let buf = '';
      const dec = new TextDecoder();
      for await (const chunk of stream) {
        const s = dec.decode(chunk, { stream: true });
        all += s;
        buf += s;
        const lines = buf.split('\n');
        buf = lines.pop() ?? '';
        for (const l of lines) sink(l);
      }
      if (buf) sink(buf);
      return all;
    };
    const tag = o.prefix ?? '  |';
    try {
      const [stdout, stderr] = await Promise.all([pump(proc.stdout, (l) => console.log(`${tag} ${l}`)), pump(proc.stderr, (l) => console.error(`${tag} ${l}`))]);
      return { code: await proc.exited, stdout, stderr };
    } finally {
      o.signal?.removeEventListener('abort', kill);
    }
  },

  spawnDetached(cmd, o) {
    mkdirSync(dirname(o.logFile), { recursive: true });
    const fd = openSync(o.logFile, 'a');
    const child = spawn(cmd[0]!, cmd.slice(1), { cwd: o.cwd, env: baseEnv(), detached: true, stdio: ['ignore', fd, fd] });
    child.unref();
    if (!child.pid) throw new Error(`could not start ${cmd[0]}`);
    return child.pid;
  },

  procCommand(pid) {
    const r = Bun.spawnSync(['ps', '-p', String(pid), '-o', 'command='], { stdout: 'pipe', stderr: 'ignore' });
    const out = r.stdout.toString().trim();
    return r.exitCode === 0 && out ? out : null;
  },

  kill: (pid) => process.kill(pid, 'SIGTERM'),
  which: (bin) => Bun.which(bin),
  readFile: (path) => (existsSync(path) ? readFileSync(path, 'utf8') : null),
  sleep,
  now: () => Date.now(),
};
