import { describe, expect, test } from 'bun:test';
import Fastify from 'fastify';
import { cachedReadiness, checkReadiness, ProbeError, type Probe } from './readiness.ts';
import { opsRoutes } from './routes.ts';

const up = (name: string, critical = false): Probe => ({ name, critical, run: async () => {} });
const down = (name: string, critical = false, err: Error = new ProbeError('http 503')): Probe => ({ name, critical, run: async () => Promise.reject(err) });
const hang = (name: string, critical = false): Probe => ({ name, critical, run: () => new Promise(() => {}) });

describe('checkReadiness', () => {
  test('ready while critical deps are up; non-critical failures are listed as degraded', async () => {
    const r = await checkReadiness([up('db', true), up('mirror', true), down('groq')]);
    expect(r.ready).toBe(true);
    expect(r.degraded).toEqual(['groq']);
    expect(r.checks.find((c) => c.name === 'groq')).toMatchObject({ ok: false, detail: 'http 503' });
  });

  test('not ready when a critical dep is down', async () => {
    const r = await checkReadiness([down('db', true), up('mirror', true)]);
    expect(r.ready).toBe(false);
    expect(r.degraded).toEqual(['db']);
  });

  test('a hanging probe times out without holding the others', async () => {
    const t0 = performance.now();
    const r = await checkReadiness([hang('mirror', true), up('db', true)], 50);
    expect(performance.now() - t0).toBeLessThan(1_000);
    expect(r.ready).toBe(false);
    expect(r.checks[0]).toMatchObject({ name: 'mirror', ok: false, detail: 'timeout' });
  });

  test('raw error text never leaves the process', async () => {
    const r = await checkReadiness([down('sepolia_rpc', false, new Error('fetch failed https://rpc.example/v2/SECRETKEY at Object.<anonymous>'))]);
    expect(r.checks[0]!.detail).toBe('unreachable');
    expect(JSON.stringify(r)).not.toContain('SECRETKEY');
  });
});

describe('cachedReadiness', () => {
  test('one probe run per TTL, shared by concurrent callers', async () => {
    let runs = 0;
    let clock = 0;
    const counted: Probe = { name: 'db', critical: true, run: async () => void runs++ };
    const get = cachedReadiness([counted], 15_000, 1_000, () => clock);
    await Promise.all([get(), get(), get()]);
    clock = 14_999;
    await get();
    expect(runs).toBe(1);
    clock = 15_000;
    await get();
    expect(runs).toBe(2);
  });
});

describe('GET /health/ready', () => {
  async function app(probes: Probe[]) {
    const a = Fastify();
    await a.register(opsRoutes, { probes });
    return a;
  }

  test('200 degraded when only non-critical deps fail', async () => {
    const a = await app([up('db', true), up('mirror', true), down('facilitator')]);
    const r = await a.inject({ url: '/health/ready' });
    expect(r.statusCode).toBe(200);
    expect(r.headers['cache-control']).toBe('no-store');
    const body = r.json();
    expect(body.success).toBe(true);
    expect(body.data.status).toBe('degraded');
    expect(body.data.degraded).toEqual(['facilitator']);
    await a.close();
  });

  test('200 ready when everything is up', async () => {
    const a = await app([up('db', true), up('mirror', true)]);
    expect((await a.inject({ url: '/health/ready' })).json().data.status).toBe('ready');
    await a.close();
  });

  test('503 NOT_READY with per-dependency detail and no stack when the DB is down', async () => {
    const a = await app([down('db', true, new Error('connect ECONNREFUSED 10.0.0.5:5432 password=hunter2')), up('mirror', true)]);
    const r = await a.inject({ url: '/health/ready' });
    expect(r.statusCode).toBe(503);
    const body = r.json();
    expect(body.error.code).toBe('NOT_READY');
    expect(body.error.details.status).toBe('not_ready');
    expect(body.error.details.checks[0]).toMatchObject({ name: 'db', ok: false, detail: 'unreachable' });
    expect(r.body).not.toContain('hunter2');
    expect(r.body).not.toContain('ECONNREFUSED');
    await a.close();
  });
});
