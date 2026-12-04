import { describe, expect, it } from 'bun:test';
import Fastify from 'fastify';
import { serializerCompiler, validatorCompiler } from 'fastify-type-provider-zod';
import { errorHandler } from '../../utils/errorHandler.ts';
import { publishThenFinish, type Publication } from './pipeline.ts';
import { kickAuditQueue, singleFlight } from './worker.ts';
import { auditRoutes, type AuditView } from './routes.ts';

const never = () => new Promise<never>(() => {});

function publication(over: Partial<Publication> = {}) {
  const log: string[] = [];
  const p: Publication = {
    opinion: async () => (log.push('opinion'), '0.0.1-1-1'),
    feedback: async () => (log.push('feedback'), '0xfeed'),
    bookOpinionFee: async (tx) => void log.push(`book opinion ${tx}`),
    bookFeedbackFee: async (tx) => void log.push(`book feedback ${tx}`),
    done: async () => void log.push('done'),
    warn: (_err, msg) => void log.push(`warn ${msg}`),
    ...over,
  };
  return { p, log };
}

describe('audit publication order', () => {
  it('marks done while fee bookings are still pending', async () => {
    const { p, log } = publication({ bookOpinionFee: never, bookFeedbackFee: never });
    await publishThenFinish(p);
    expect(log).toEqual(['opinion', 'feedback', 'done']);
  });

  it('books the opinion fee concurrently with the ERC-8004 feedback', async () => {
    const { p, log } = publication({
      feedback: async () => {
        log.push('feedback start');
        await Bun.sleep(5);
        log.push('feedback end');
        return '0xfeed';
      },
    });
    const { fees } = await publishThenFinish(p);
    await fees;
    expect(log.slice(0, 4)).toEqual(['opinion', 'feedback start', 'book opinion 0.0.1-1-1', 'feedback end']);
  });

  it('a failed booking is logged and never blocks or fails publication', async () => {
    const { p, log } = publication({ bookOpinionFee: async () => Promise.reject(new Error('mirror lag')) });
    const { fees } = await publishThenFinish(p);
    await fees;
    expect(log).toContain('done');
    expect(log).toContain('warn opinion fee booking failed');
    expect(log).toContain('book feedback 0xfeed');
  });

  it('books nothing for steps a prior attempt finished or feedback that was not recorded', async () => {
    const { p, log } = publication({ opinion: null, feedback: async () => (log.push('feedback'), null) });
    const { fees } = await publishThenFinish(p);
    await fees;
    expect(log).toEqual(['feedback', 'done']);
  });

  it('a failed publish never marks the audit done', async () => {
    const { p, log } = publication({ opinion: async () => Promise.reject(new Error('hcs down')) });
    await expect(publishThenFinish(p)).rejects.toThrow('hcs down');
    expect(log).not.toContain('done');
  });
});

describe('audit queue kick', () => {
  it('never overlaps runs; calls during a run collapse into one more pass', async () => {
    let running = 0;
    let maxRunning = 0;
    let runs = 0;
    const tick = singleFlight(async () => {
      runs++;
      maxRunning = Math.max(maxRunning, ++running);
      await Bun.sleep(5);
      running--;
    });
    await Promise.all([tick(), tick(), tick(), tick()]);
    expect(maxRunning).toBe(1);
    expect(runs).toBe(2);
    await tick();
    expect(runs).toBe(3);
  });

  it('a failed run rejects its callers and does not wedge the next one', async () => {
    let fail = true;
    const tick = singleFlight(async () => {
      if (fail) throw new Error('db down');
    });
    await expect(tick()).rejects.toThrow('db down');
    fail = false;
    await tick();
  });

  it('is a no-op when the workers are not running', () => {
    expect(() => kickAuditQueue()).not.toThrow();
  });
});

describe('GET /audit/:id view cache', () => {
  const ID = 'cmx0000000000000000000001';
  const row = (status: string): AuditView => ({
    id: ID, account: '0.0.10349677', agentId: null, ledgerTopicId: null, feeTxId: '0.0.7162784-1796380000-000000001', status, books: null, patterns: null,
    reconciliation: null, testBuy: null, opinion: status === 'done' ? 'CLEAN' : null, figures: null, findings: [], hashes: null, opinionSeq: null, opinionTxId: null,
    feedbackTx: null, model: null, createdAt: new Date(0), finishedAt: null,
  });
  async function app(status: string | null) {
    const calls: string[] = [];
    const a = Fastify();
    a.setValidatorCompiler(validatorCompiler);
    a.setSerializerCompiler(serializerCompiler);
    a.setErrorHandler(errorHandler);
    await a.register(auditRoutes, { loadView: async (id) => (calls.push(id), status ? row(status) : null) });
    return { a, calls, get: () => a.inject({ url: `/audit/${ID}` }) };
  }

  it.each(['done', 'untied', 'failed'])('serves a %s audit from cache after the first load', async (status) => {
    const { calls, get } = await app(status);
    const [r1, r2] = [await get(), await get()];
    expect(r1.statusCode).toBe(200);
    expect(r2.json()).toEqual(r1.json());
    expect(r1.json().data.status).toBe(status);
    expect(calls.length).toBe(1);
  });

  it.each(['queued', 'running', 'PENDING_PAYMENT'])('reloads a %s audit on every request', async (status) => {
    const { calls, get } = await app(status);
    await get();
    await get();
    expect(calls.length).toBe(2);
  });

  it('does not cache a missing audit', async () => {
    const { calls, get } = await app(null);
    expect((await get()).statusCode).toBe(404);
    expect((await get()).statusCode).toBe(404);
    expect(calls.length).toBe(2);
  });
});
