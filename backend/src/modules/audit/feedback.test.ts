import { describe, expect, it } from 'bun:test';
import Fastify from 'fastify';
import rateLimit from '@fastify/rate-limit';
import { serializerCompiler, validatorCompiler } from 'fastify-type-provider-zod';
import { errorHandler } from '../../utils/errorHandler.ts';
import { HCS_MAX_BYTES } from '../../lib/hedera/hcs.ts';
import { FeedbackBody, clientHash, clientPrefix, feedbackPrompt, type SaveResult } from './feedback.ts';
import { opinionMessage } from './publish.ts';
import { auditRoutes } from './routes.ts';

const ID = 'cmx0000000000000000000001';

describe('feedback body', () => {
  it('accepts yes/no or booleans and strips control characters', () => {
    expect(FeedbackBody.parse({ useful: 4, wouldPay: 'yes', note: ' good\nlist\u0007 ' })).toEqual({ useful: 4, wouldPay: true, note: 'good list' });
    expect(FeedbackBody.parse({ useful: 1, wouldPay: false })).toEqual({ useful: 1, wouldPay: false });
  });
  it.each([
    [{ useful: 0, wouldPay: 'yes' }],
    [{ useful: 6, wouldPay: 'no' }],
    [{ useful: 2.5, wouldPay: 'no' }],
    [{ useful: 3, wouldPay: 'maybe' }],
    [{ useful: 3 }],
    [{ useful: 3, wouldPay: 'yes', note: 'x'.repeat(281) }],
    [{ useful: 3, wouldPay: 'yes', extra: 1 }],
  ])('rejects %p', (b) => expect(FeedbackBody.safeParse(b).success).toBe(false));
  it('a client is one IPv4 address or one IPv6 /64', () => {
    expect(clientPrefix('203.0.113.9')).toBe('203.0.113.9');
    expect(clientPrefix('::ffff:203.0.113.9')).toBe('203.0.113.9');
    expect(clientPrefix('2001:db8:1:2::1')).toBe('2001:db8:1:2::/64');
    expect(clientHash('2001:db8:1:2::1')).toBe(clientHash('2001:db8:1:2:ffff:ffff:ffff:ffff'));
    expect(clientHash('2001:db8:1:2::1')).not.toBe(clientHash('2001:db8:1:3::1'));
  });
  it('client key is a stable keyed hash, never the IP', () => {
    expect(clientHash('203.0.113.9')).toBe(clientHash('203.0.113.9'));
    expect(clientHash('203.0.113.9')).not.toContain('203');
    expect(clientHash('203.0.113.9')).not.toBe(clientHash('203.0.113.10'));
  });
});

describe('validation prompt', () => {
  it('appears only once an opinion exists, with the free POST', () => {
    expect(feedbackPrompt(ID, false)).toBeNull();
    const p = feedbackPrompt(ID, true)!;
    expect(p.questions).toHaveLength(2);
    expect(p.answer.url).toEndWith(`/audit/${ID}/feedback`);
    expect(p.answer.cost).toBe('free');
  });

  const f = { revenueUsdMicro: '123456789012', armsLengthRevenueUsdMicro: '123456789012', relatedRevenueUsdMicro: '123456789012', costsUsdMicro: '123456789012', sales: 99999, payers: 9999, independentPayers: 9999, marginPct: 99.99, armsLengthMarginPct: 99.99, washScore: 100, relatedSharePct: 99.99 };
  const h = 'f'.repeat(64);
  const base = {
    auditId: ID, account: '0.0.10349677', source: 'PAID' as const, opinion: 'QUALIFIED' as const, figures: f, findings: Array.from({ length: 30 }, (_, i) => `SOME_LONG_FINDING_CODE_NUMBER_${i}`),
    hashes: { books: h, patterns: h, reconciliation: h, report: h }, model: 'openai/gpt-oss-120b', ts: new Date().toISOString(),
  };
  const size = (m: unknown) => new TextEncoder().encode(JSON.stringify(m)).length;

  it('OPINIONS message carries the prompt and still fits one chunk', () => {
    const url = `https://a-fairly-long-tunnel-name-here.trycloudflare.com/audit/${ID}/feedback`;
    const msg = opinionMessage({ ...base, feedbackUrl: url });
    expect(msg.ask).toEqual({ q: ['useful 1-5', 'wouldPay yes/no'], post: url });
    expect(size(msg)).toBeLessThanOrEqual(HCS_MAX_BYTES);
    expect(msg.findings.length).toBeGreaterThan(0);
  });
  it('an oversized URL drops the prompt rather than blocking the opinion', () => {
    const msg = opinionMessage({ ...base, feedbackUrl: `https://${'x'.repeat(1100)}.example/f` });
    expect(msg.ask).toBeUndefined();
    expect(size(msg)).toBeLessThanOrEqual(HCS_MAX_BYTES);
  });
});

describe('POST /audit/:id/feedback', () => {
  async function app(result: SaveResult, calls: unknown[] = []) {
    const a = Fastify();
    a.setValidatorCompiler(validatorCompiler);
    a.setSerializerCompiler(serializerCompiler);
    a.setErrorHandler(errorHandler);
    await a.register(rateLimit, { global: true, max: 120, timeWindow: '1 minute' });
    await a.register(auditRoutes, {
      saveFeedback: async (...args) => {
        calls.push(args);
        return result;
      },
    });
    return a;
  }
  const post = (a: Awaited<ReturnType<typeof app>>, body: unknown, id = ID, remoteAddress = '127.0.0.1') =>
    a.inject({ method: 'POST', url: `/audit/${id}/feedback`, payload: body as object, remoteAddress });

  it('stores a valid reply as 201 with the normalized body and caller IP', async () => {
    const calls: unknown[] = [];
    const a = await app({ status: 'saved' }, calls);
    const r = await post(a, { useful: 5, wouldPay: 'yes', note: 'caught a wash buyer' });
    expect(r.statusCode).toBe(201);
    expect(r.json().data).toEqual({ auditId: ID, status: 'saved' });
    expect(calls[0]).toEqual([ID, '127.0.0.1', { useful: 5, wouldPay: true, note: 'caught a wash buyer' }]);
    await a.close();
  });
  it('a repeat from the same client is an update (200)', async () => {
    const a = await app({ status: 'updated' });
    expect((await post(a, { useful: 2, wouldPay: 'no' })).statusCode).toBe(200);
    await a.close();
  });
  it('rejects bad input before touching storage', async () => {
    const calls: unknown[] = [];
    const a = await app({ status: 'saved' }, calls);
    expect((await post(a, { useful: 9, wouldPay: 'yes' })).statusCode).toBe(400);
    expect((await post(a, { useful: 3, wouldPay: 'yes' }, 'NOT-AN-ID')).statusCode).toBe(400);
    expect(calls).toHaveLength(0);
    await a.close();
  });
  it.each([
    ['not_found', 404, 'AUDIT_NOT_FOUND'],
    ['no_opinion', 409, 'NO_OPINION_YET'],
    ['full', 429, 'FEEDBACK_FULL'],
    ['unavailable', 503, 'FEEDBACK_UNAVAILABLE'],
  ] as const)('%s maps to %d without internals', async (status, code, err) => {
    const a = await app({ status });
    const r = await post(a, { useful: 3, wouldPay: 'no' });
    expect(r.statusCode).toBe(code);
    expect(r.json().error.code).toBe(err);
    expect(r.body).not.toContain('migration');
    await a.close();
  });
  it('is rate limited to 5 per minute per client', async () => {
    const a = await app({ status: 'updated' });
    const codes = [];
    for (let i = 0; i < 7; i++) codes.push((await post(a, { useful: 3, wouldPay: 'no' })).statusCode);
    expect(codes).toEqual([200, 200, 200, 200, 200, 429, 429]);
    await a.close();
  });
  it('rotating addresses inside one IPv6 /64 shares one limit', async () => {
    const a = await app({ status: 'updated' });
    const codes = [];
    for (let i = 1; i <= 6; i++) codes.push((await post(a, { useful: 3, wouldPay: 'no' }, ID, `2001:db8:1:2::${i}`)).statusCode);
    expect(codes).toEqual([200, 200, 200, 200, 200, 429]);
    expect((await post(a, { useful: 3, wouldPay: 'no' }, ID, '2001:db8:1:3::1')).statusCode).toBe(200);
    await a.close();
  });
});
