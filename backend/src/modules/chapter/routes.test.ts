import { describe, expect, test } from 'bun:test';
import Fastify from 'fastify';
import { claimWindowGate } from './routes.ts';

const OPEN = 'cmxopen0000000000000000001';
const CLOSED = 'cmxclosed00000000000000001';
const windows: Record<string, { status: string; claimsCloseAt: Date | null }> = {
  [OPEN]: { status: 'CLAIMS', claimsCloseAt: new Date(Date.now() + 60_000) },
  [CLOSED]: { status: 'CLOSED', claimsCloseAt: new Date(Date.now() - 60_000) },
};

// Stand-in for the x402 onRequest hook: anything that reaches it is asked to pay.
async function gated() {
  const app = Fastify();
  app.addHook('onRequest', claimWindowGate(async (id) => windows[id] ?? null));
  app.addHook('onRequest', async (_req, reply) => reply.code(402).send({ error: 'Payment required' }));
  await app.register(async (r) => r.post('/cases/:caseId/claims', async () => ({ ok: true })), { prefix: '/chapter' });
  return app;
}

describe('claim window gate', () => {
  test('a closed or unknown case is refused before the 402; an open one is priced', async () => {
    const app = await gated();
    const post = (id: string) => app.inject({ method: 'POST', url: `/chapter/cases/${id}/claims`, payload: {} });
    const closed = await post(CLOSED);
    expect(closed.statusCode).toBe(422);
    expect(closed.json().error.code).toBe('CLAIMS_CLOSED');
    expect((await post('cmxmissing0000000000000001')).statusCode).toBe(404);
    expect((await post('bad-id!')).statusCode).toBe(404);
    expect((await post(OPEN)).statusCode).toBe(402);
    await app.close();
  });
});
