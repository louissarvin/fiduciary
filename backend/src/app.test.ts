import { describe, expect, test } from 'bun:test';
import Fastify from 'fastify';
import rateLimit from '@fastify/rate-limit';
import { trustProxySetting } from './app.ts';

// Same keying as buildApp: the plugin's default key is req.ip.
async function limited(trust: string | undefined) {
  const app = Fastify({ trustProxy: trustProxySetting(trust) });
  await app.register(rateLimit, { global: true, max: 1, timeWindow: '1 minute' });
  app.get('/', async () => 'ok');
  return app;
}

describe('rate-limit keying', () => {
  test('unset TRUST_PROXY trusts no proxy', () => {
    expect(trustProxySetting(undefined)).toBe(false);
    expect(trustProxySetting(' , ')).toBe(false);
    expect(trustProxySetting('10.0.0.0/8, uniquelocal')).toEqual(['10.0.0.0/8', 'uniquelocal']);
  });

  test('spoofed X-Real-IP and X-Forwarded-For do not mint new buckets', async () => {
    const app = await limited(undefined);
    const codes = [];
    for (const ip of ['1.1.1.1', '2.2.2.2', '3.3.3.3']) {
      const r = await app.inject({ url: '/', remoteAddress: '203.0.113.9', headers: { 'x-real-ip': ip, 'x-forwarded-for': ip } });
      codes.push(r.statusCode);
    }
    expect(codes).toEqual([200, 429, 429]);
    await app.close();
  });

  test('a trusted proxy forwards distinct clients into distinct buckets', async () => {
    const app = await limited('127.0.0.1');
    const hit = (ip: string) => app.inject({ url: '/', remoteAddress: '127.0.0.1', headers: { 'x-forwarded-for': ip } }).then((r) => r.statusCode);
    expect([await hit('1.1.1.1'), await hit('2.2.2.2'), await hit('1.1.1.1')]).toEqual([200, 200, 429]);
    await app.close();
  });

  test('an untrusted peer cannot claim to be a proxy', async () => {
    const app = await limited('127.0.0.1');
    const hit = (ip: string) => app.inject({ url: '/', remoteAddress: '198.51.100.7', headers: { 'x-forwarded-for': ip } }).then((r) => r.statusCode);
    expect([await hit('1.1.1.1'), await hit('2.2.2.2')]).toEqual([200, 429]);
    await app.close();
  });
});
