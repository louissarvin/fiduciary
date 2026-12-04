import { env } from '../../config/main-config.ts';
import { prisma } from '../../lib/prisma.ts';

export type Probe = { name: string; critical: boolean; run: (signal: AbortSignal) => Promise<void> };
export type DepStatus = { name: string; ok: boolean; critical: boolean; ms: number; detail?: string };
export type Readiness = { ready: boolean; degraded: string[]; checks: DepStatus[]; checkedAt: string };

/** Client-safe probe failure; only these details are ever returned. */
export class ProbeError extends Error {}

const TIMEOUT_MS = 3_000;

async function getOk(url: string, signal: AbortSignal, headers?: Record<string, string>) {
  const res = await fetch(url, { signal, headers });
  if (res.status === 401 || res.status === 403) throw new ProbeError('auth rejected');
  if (!res.ok) throw new ProbeError(`http ${res.status}`);
  return res;
}

async function chainId(url: string, expected: number, signal: AbortSignal) {
  const res = await fetch(url, {
    method: 'POST',
    signal,
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'eth_chainId', params: [] }),
  });
  if (!res.ok) throw new ProbeError(`http ${res.status}`);
  const body = (await res.json()) as { result?: string };
  if (typeof body.result !== 'string' || Number(body.result) !== expected) throw new ProbeError('unexpected chain id');
}

const TOPICS = ['HCS_LEDGER_TOPIC_ID', 'HCS_OPINIONS_TOPIC_ID', 'HCS_DOCKETS_TOPIC_ID', 'HCS_HEARTBEATS_TOPIC_ID', 'HCS_CONSENT_TOPIC_ID', 'HCS_AUDIT_TRAIL_TOPIC_ID'] as const;

/** Production probes. Groq and the facilitator are hit with free GETs only; no tokens are spent. */
export const defaultProbes: Probe[] = [
  {
    name: 'db',
    critical: true,
    run: async () => {
      await prisma.$queryRaw`SELECT 1`;
    },
  },
  {
    name: 'mirror',
    critical: true,
    run: async (signal) => {
      const body = (await (await getOk(`${env.MIRROR_URL}/api/v1/network/exchangerate`, signal)).json()) as { current_rate?: { hbar_equivalent?: number } };
      if (!body.current_rate?.hbar_equivalent) throw new ProbeError('no exchange rate');
    },
  },
  { name: 'hedera_rpc', critical: false, run: (signal) => chainId(env.HEDERA_RPC_URL, 296, signal) },
  { name: 'sepolia_rpc', critical: false, run: (signal) => chainId(env.SEPOLIA_RPC_URL, 11155111, signal) },
  {
    name: 'groq',
    critical: false,
    run: async (signal) => void (await getOk('https://api.groq.com/openai/v1/models', signal, { authorization: `Bearer ${env.GROQ_API_KEY}` })),
  },
  { name: 'facilitator', critical: false, run: async (signal) => void (await getOk(`${env.X402_FACILITATOR_URL}/supported`, signal)) },
  {
    name: 'hcs_topics',
    critical: false,
    run: async () => {
      const missing = TOPICS.filter((t) => !env[t]);
      if (missing.length) throw new ProbeError(`unset: ${missing.join(',')}`);
    },
  },
];

async function runProbe(p: Probe, timeoutMs: number): Promise<DepStatus> {
  const started = performance.now();
  const ctl = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  // The race covers probes that ignore the signal (Prisma).
  const timeout = new Promise<never>((_, rej) => {
    timer = setTimeout(() => {
      ctl.abort();
      rej(new ProbeError('timeout'));
    }, timeoutMs);
  });
  try {
    await Promise.race([p.run(ctl.signal), timeout]);
    return { name: p.name, ok: true, critical: p.critical, ms: Math.round(performance.now() - started) };
  } catch (e) {
    // Raw errors can carry RPC URLs with keys or driver internals; only ProbeError text leaves the process.
    const detail = e instanceof ProbeError ? e.message : 'unreachable';
    return { name: p.name, ok: false, critical: p.critical, ms: Math.round(performance.now() - started), detail };
  } finally {
    clearTimeout(timer);
  }
}

export async function checkReadiness(probes: Probe[], timeoutMs = TIMEOUT_MS): Promise<Readiness> {
  const checks = await Promise.all(probes.map((p) => runProbe(p, timeoutMs)));
  return {
    ready: checks.every((c) => c.ok || !c.critical),
    degraded: checks.filter((c) => !c.ok).map((c) => c.name),
    checks,
    checkedAt: new Date().toISOString(),
  };
}

/** Single-flight cache: concurrent and repeated calls within `ttlMs` share one probe run. */
export function cachedReadiness(probes: Probe[], ttlMs = 15_000, timeoutMs = TIMEOUT_MS, now = () => Date.now()) {
  let last: { at: number; value: Promise<Readiness> } | null = null;
  return () => {
    if (last && now() - last.at < ttlMs) return last.value;
    const value = checkReadiness(probes, timeoutMs);
    last = { at: now(), value };
    return value;
  };
}
