import { describe, expect, test } from 'bun:test';
import Fastify from 'fastify';
import cors from '@fastify/cors';
import { serializerCompiler, validatorCompiler } from 'fastify-type-provider-zod';
import { ContractFunctionRevertedError, zeroAddress, type Address } from 'viem';
import { identityAbi } from '../../lib/evm/erc8004.ts';
import { corsOptions, webOrigins } from '../../app.ts';
import { auditRoutes, type AuditListRow, type AuditView } from '../audit/routes.ts';
import { historyView } from '../settlement/routes.ts';
import { decodeDataUri, projectRegistration, type AgentReads } from './agents.ts';
import { webRoutes } from './routes.ts';

const OWNER = '0x195bb591b771d4bfbeb3167d2e358b5a5ef039bf' as Address;
const WALLET = '0x00000000000000000000000000000000009e2c33' as Address;
const reg = { type: 'https://eips.ethereum.org/EIPS/eip-8004#registration-v1', name: 'Desk', image: 'javascript:alert(1)', services: [{ name: 'MCP', endpoint: 'https://x.test/mcp' }, 'junk'], registrations: [{ agentId: 7, agentRegistry: 'eip155:296:0x8004' }], extra: 'dropped' };
const dataUri = `data:application/json;base64,${Buffer.from(JSON.stringify(reg)).toString('base64')}`;

function fakeReads(over: Partial<AgentReads> = {}) {
  const calls = { owner: 0 };
  const reads: AgentReads = {
    ownerOf: async (id) => {
      calls.owner++;
      if (id === 404n) throw new ContractFunctionRevertedError({ abi: identityAbi, functionName: 'ownerOf' });
      if (id === 502n) throw new Error('fetch failed');
      return OWNER;
    },
    agentWallet: async () => WALLET,
    tokenUri: async () => dataUri,
    summary: async () => [3n, 875n, 1] as const,
    accountOf: async (evm) => (evm === WALLET ? '0.0.10366003' : '0.0.10349727'),
    ...over,
  };
  return { reads, calls };
}

async function webApp(reads: AgentReads) {
  const app = Fastify();
  app.setValidatorCompiler(validatorCompiler);
  app.setSerializerCompiler(serializerCompiler);
  await app.register(webRoutes, { reads });
  return app;
}

describe('GET /agents/:agentId', () => {
  test('identity, decoded registration and Fiduciary reputation', async () => {
    const app = await webApp(fakeReads().reads);
    const r = await app.inject({ url: '/agents/7' });
    expect(r.statusCode).toBe(200);
    const d = r.json().data;
    expect(d.owner).toEqual({ evm: OWNER, account: '0.0.10349727' });
    expect(d.agentWallet).toEqual({ evm: WALLET, account: '0.0.10366003' });
    expect(d.registrationSource).toBe('data-uri');
    expect(d.agentUri).toBeNull();
    expect(d.registration.name).toBe('Desk');
    expect(d.registration.image).toBeNull();
    expect(d.registration.services).toEqual([{ name: 'MCP', endpoint: 'https://x.test/mcp', version: null }]);
    expect(d.registration.registrations).toEqual([{ agentId: '7', agentRegistry: 'eip155:296:0x8004' }]);
    expect(d.registration).not.toHaveProperty('extra');
    expect(d.reputation).toMatchObject({ count: '3', summaryValue: '875', summaryValueDecimals: 1, average: '87.5' });
    await app.close();
  });

  test('cleared wallet, external URI and failed optional reads degrade to null', async () => {
    const { reads } = fakeReads({ agentWallet: async () => zeroAddress, tokenUri: async () => 'ipfs://bafy/agent.json', summary: async () => Promise.reject(new Error('rpc')) });
    const app = await webApp(reads);
    const d = (await app.inject({ url: '/agents/8' })).json().data;
    expect(d.agentWallet).toBeNull();
    expect(d.agentUri).toBe('ipfs://bafy/agent.json');
    expect(d.registrationSource).toBe('external');
    expect(d.registration).toBeNull();
    expect(d.reputation).toBeNull();
    await app.close();
  });

  test('a reverted ownerOf is a cached 404; an RPC failure is an uncached 502', async () => {
    const { reads, calls } = fakeReads();
    const app = await webApp(reads);
    expect((await app.inject({ url: '/agents/404' })).statusCode).toBe(404);
    expect((await app.inject({ url: '/agents/404' })).json().error.code).toBe('AGENT_NOT_FOUND');
    expect(calls.owner).toBe(1);
    const bad = await app.inject({ url: '/agents/502' });
    expect(bad.statusCode).toBe(502);
    expect(bad.body).not.toContain('fetch failed');
    await app.inject({ url: '/agents/502' });
    expect(calls.owner).toBe(3);
    await app.close();
  });

  test('rejects non-canonical and out-of-range ids', async () => {
    const app = await webApp(fakeReads().reads);
    for (const id of ['07', '-1', '0x10', 'abc', '1.5', '1e3', (2n ** 256n).toString()]) expect((await app.inject({ url: `/agents/${id}` })).statusCode).toBe(400);
    await app.close();
  });

  test('data URI decoding is bounded and tolerant', () => {
    expect(decodeDataUri('data:application/json,%7B%22name%22%3A%22a%22%7D')).toEqual({ name: 'a' });
    expect(decodeDataUri('data:application/json;base64,!!!')).toBeNull();
    expect(decodeDataUri('data:text/html,<script>')).toBeNull();
    expect(decodeDataUri(`data:application/json,${'a'.repeat(200_000)}`)).toBeNull();
    expect(projectRegistration([1])).toBeNull();
  });
});

describe('auction history', () => {
  test('newest-first rows become an ascending, formatted series', () => {
    const at = new Date('2026-12-05T00:00:00Z');
    const rows = [
      { block: 102n, priceMicroUsdc: '1500000', raisedMicroUsdc: '30000000', createdAt: new Date(at.getTime() + 60_000) },
      { block: 101n, priceMicroUsdc: '1000000', raisedMicroUsdc: '5', createdAt: at },
    ];
    expect(historyView(rows)).toEqual([
      { block: '101', priceUsdcPerShare: '1.000000', raisedUsdc: '0.000005', at: at.toISOString() },
      { block: '102', priceUsdcPerShare: '1.500000', raisedUsdc: '30.000000', at: '2026-12-05T00:01:00.000Z' },
    ]);
    expect(rows[0]!.block).toBe(102n);
  });
});

describe('opinion and audit list', () => {
  const ACCT = '0.0.11724724';
  const row = (i: number, status = 'done'): AuditListRow => ({
    id: `cmx00000000000000000000${String(i).padStart(2, '0')}`, account: ACCT, feeTxId: `0.0.7162784-17963800${i}-000000001`, status,
    opinion: status === 'done' ? 'QUALIFIED' : null, opinionSeq: status === 'done' ? i : null, opinionTxId: null, createdAt: new Date(i * 1000), finishedAt: null,
  });

  async function auditApp(rows: AuditListRow[], opinion: AuditView | null = null) {
    const seen: unknown[] = [];
    const app = Fastify();
    app.setValidatorCompiler(validatorCompiler);
    app.setSerializerCompiler(serializerCompiler);
    await app.register(auditRoutes, {
      latestOpinion: async () => opinion,
      listAudits: async (account, limit, cursor) => (seen.push({ account, limit, cursor }), rows.slice(0, limit + 1)),
    });
    return { app, seen };
  }

  test('lists with a keyset cursor and never exposes the payer', async () => {
    const { app, seen } = await auditApp([row(3), row(2, 'untied'), row(1)]);
    const r = await app.inject({ url: `/audits?account=${ACCT}&limit=2` });
    const d = r.json().data;
    expect(d.items.map((i: { status: string }) => i.status)).toEqual(['done', 'untied']);
    expect(d.items[0].source).toBe('PAID');
    expect(d.items[0].links.feeTx).toContain('/transaction/0.0.7162784-');
    expect(d.nextCursor).toBe(`2000_${row(2).id}`);
    expect(r.body).not.toContain('payer');
    await app.inject({ url: `/audits?account=${ACCT}&limit=2&cursor=${d.nextCursor}` });
    expect(seen[1]).toEqual({ account: ACCT, limit: 2, cursor: { at: new Date(2000), id: row(2).id } });
    await app.close();
  });

  test('last page has no cursor; bad params are 400', async () => {
    const { app } = await auditApp([row(1)]);
    expect((await app.inject({ url: `/audits?account=${ACCT}` })).json().data.nextCursor).toBeNull();
    for (const q of ['account=0.0.01', `account=${ACCT}&limit=51`, `account=${ACCT}&cursor=x`, `account=${ACCT}&extra=1`, '']) {
      expect((await app.inject({ url: `/audits?${q}` })).statusCode).toBe(400);
    }
    await app.close();
  });

  test('GET /opinion/:accountId is 404 without a public opinion', async () => {
    const { app } = await auditApp([]);
    const r = await app.inject({ url: `/opinion/${ACCT}` });
    expect(r.statusCode).toBe(404);
    expect(r.json().error.code).toBe('OPINION_NOT_FOUND');
    await app.close();
  });
});

describe('CORS for browser x402', () => {
  const WEB = 'https://fiduciary.example';
  async function corsApp() {
    const app = Fastify();
    await app.register(cors, corsOptions(webOrigins(`${WEB}/`, 'https://preview.fiduciary.example, http://localhost:5173')));
    app.post('/audit', async (_req, reply) => reply.code(402).header('PAYMENT-REQUIRED', 'e30=').send({}));
    return app;
  }

  test('origins: WEB_URL origin plus exact WEB_ORIGINS; paths and wildcards fail', () => {
    expect(webOrigins('https://a.example/app', 'https://b.example/,http://localhost:5173')).toEqual(['https://a.example', 'https://b.example', 'http://localhost:5173']);
    for (const bad of ['*', 'https://b.example/path', 'ftp://b.example', 'b.example']) expect(() => webOrigins(WEB, bad)).toThrow();
  });

  test('preflight allows the x402 request headers for a listed origin', async () => {
    const app = await corsApp();
    const r = await app.inject({
      method: 'OPTIONS', url: '/audit',
      headers: { origin: 'http://localhost:5173', 'access-control-request-method': 'POST', 'access-control-request-headers': 'content-type,payment-signature,access-control-expose-headers' },
    });
    expect(r.statusCode).toBe(204);
    expect(r.headers['access-control-allow-origin']).toBe('http://localhost:5173');
    const allowed = String(r.headers['access-control-allow-headers']).toLowerCase();
    for (const h of ['payment-signature', 'x-payment', 'content-type', 'access-control-expose-headers']) expect(allowed).toContain(h);
    expect(String(r.headers['access-control-allow-methods'])).toBe('GET, HEAD, POST');
    await app.close();
  });

  test('a 402 exposes PAYMENT-REQUIRED and settlement headers to the page', async () => {
    const app = await corsApp();
    const r = await app.inject({ method: 'POST', url: '/audit', headers: { origin: WEB } });
    expect(r.statusCode).toBe(402);
    expect(r.headers['access-control-allow-origin']).toBe(WEB);
    expect(String(r.headers['access-control-expose-headers'])).toBe('PAYMENT-REQUIRED, PAYMENT-RESPONSE, X-PAYMENT-RESPONSE, Retry-After');
    expect(String(r.headers.vary)).toContain('Origin');
    await app.close();
  });

  test('an unlisted origin gets no allow-origin', async () => {
    const app = await corsApp();
    const r = await app.inject({ method: 'OPTIONS', url: '/audit', headers: { origin: 'https://evil.example', 'access-control-request-method': 'POST' } });
    expect(r.headers['access-control-allow-origin']).toBeUndefined();
    await app.close();
  });
});
