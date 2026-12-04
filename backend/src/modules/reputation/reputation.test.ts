import { afterAll, describe, expect, test } from 'bun:test';
import Fastify from 'fastify';
import { serializerCompiler, validatorCompiler } from 'fastify-type-provider-zod';
import { keccak256 } from 'viem';
import { HEDERA_CHAIN_ID } from '../../config/main-config.ts';
import { giveAuditFeedback } from '../../lib/evm/erc8004.ts';
import { AUDITOR } from '../../lib/hedera/operators.ts';
import { errorHandler } from '../../utils/errorHandler.ts';
import { AGENT_REGISTRY } from '../discovery/identity.ts';
import { buildFeedbackFile, feedbackFileUrl, feedbackHash, feedbackSkipReason, feedbackValue, type FeedbackFileInput } from './file.ts';
import { reputationRoutes } from './routes.ts';

const HTTPS = 'https://fiduciary.example';
const ID = 'cmx9bsi0400001nw88g1uvwzu';
const input: FeedbackFileInput = {
  auditId: ID, agentId: '242', value: 16, endpoint: 'https://agent.example/buy', payer: '0.0.5001', feeTxId: '0.0.5001-1764900000-000000001',
  opinion: 'QUALIFIED', reportSha256: 'ab'.repeat(32), createdAt: new Date('2026-12-05T08:00:00Z'),
};

describe('EIP-8004 feedback file', () => {
  test('carries every MUST field in the EIP namespaced form', () => {
    const f = JSON.parse(buildFeedbackFile(input, HTTPS));
    expect(f).toMatchObject({
      agentRegistry: AGENT_REGISTRY,
      agentId: 242,
      clientAddress: `eip155:${HEDERA_CHAIN_ID}:${AUDITOR.evm}`,
      createdAt: '2026-12-05T08:00:00.000Z',
      value: 16,
      valueDecimals: 0,
      tag1: 'audit',
      tag2: 'fiduciary',
      endpoint: 'https://agent.example/buy',
      proofOfPayment: { fromAddress: '0.0.5001', toAddress: AUDITOR.id, chainId: String(HEDERA_CHAIN_ID), txHash: input.feeTxId },
      audit: { id: ID, url: `${HTTPS}/audit/${ID}`, opinion: 'QUALIFIED' },
    });
    expect(AGENT_REGISTRY).toMatch(/^eip155:296:0x[0-9a-fA-F]{40}$/);
  });

  test('no endpoint or payment proof when there is none', () => {
    const f = JSON.parse(buildFeedbackFile({ ...input, endpoint: null, feeTxId: 'self:0.0.1:2026-12-05T00:00:00.000Z' }, HTTPS));
    expect(f).not.toHaveProperty('endpoint');
    expect(f).not.toHaveProperty('proofOfPayment');
  });

  test('value is a clamped whole percent', () => {
    expect([feedbackValue(0.164), feedbackValue(null), feedbackValue(1.7), feedbackValue(-0.2)]).toEqual([16, 0, 100, 0]);
  });
});

describe('https guard', () => {
  test('feedback is skipped unless PUBLIC_URL is a public https host', () => {
    expect(feedbackSkipReason(HTTPS)).toBeNull();
    for (const u of ['http://localhost:3700', 'https://localhost:3700', 'https://127.0.0.1', 'http://fiduciary.example']) expect(feedbackSkipReason(u)).toContain('not a public https host');
  });

  test('giveAuditFeedback refuses a non-https URI before touching the chain', async () => {
    const p = { agentId: 1n, value: 1, endpoint: '', hash: keccak256('0x00') };
    await expect(giveAuditFeedback({ ...p, uri: `http://localhost:3700/feedback/${ID}.json` })).rejects.toThrow('refusing non-https feedbackURI');
  });

  test('feedbackURI points at the immutable file route', () => {
    expect(feedbackFileUrl(ID, `${HTTPS}/`)).toBe(`${HTTPS}/feedback/${ID}.json`);
  });
});

describe('GET /feedback/:auditId.json', async () => {
  // Non-ASCII proves the hash is over the UTF-8 bytes on the wire, not the JS string.
  const file = buildFeedbackFile({ ...input, opinion: 'QUALIFIÉ' }, HTTPS);
  const app = Fastify();
  app.setValidatorCompiler(validatorCompiler);
  app.setSerializerCompiler(serializerCompiler);
  app.setErrorHandler(errorHandler);
  await app.register(reputationRoutes, { load: async (id) => (id === ID ? file : null) });
  afterAll(() => app.close());

  test('serves the stored bytes; keccak256 of the body is the feedbackHash', async () => {
    const r = await app.inject({ url: `/feedback/${ID}.json` });
    expect(r.statusCode).toBe(200);
    expect(r.headers['content-type']).toStartWith('application/json');
    expect(r.headers['cache-control']).toContain('immutable');
    expect(r.headers['access-control-allow-origin']).toBe('*');
    expect(r.rawPayload.equals(Buffer.from(file, 'utf8'))).toBe(true);
    expect(keccak256(new Uint8Array(r.rawPayload))).toBe(feedbackHash(file));
    expect(r.headers.etag).toBe(`"${feedbackHash(file)}"`);
  });

  test('404 without a file, 400 on a malformed id', async () => {
    expect((await app.inject({ url: `/feedback/${'a'.repeat(25)}.json` })).statusCode).toBe(404);
    expect((await app.inject({ url: '/feedback/..%2Fetc.json' })).statusCode).toBe(400);
  });
});
