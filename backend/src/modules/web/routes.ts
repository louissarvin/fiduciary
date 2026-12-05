import type { FastifyPluginAsync } from 'fastify';
import type { ZodTypeProvider } from 'fastify-type-provider-zod';
import { z } from 'zod';
import { fail, ok } from '../../utils/errorHandler.ts';
import { errMsg } from '../../utils/errMsg.ts';
import { keyedCache } from '../../utils/keyedCache.ts';
import { chainReads, loadAgent, type AgentReads } from './agents.ts';

const AGENT_TTL_MS = 60_000;
const UINT256_MAX = 2n ** 256n - 1n;

const AGENT_ID = /^(0|[1-9]\d{0,77})$/;
// Zod 4 runs refinements after a failed regex, so BigInt must never see unchecked input.
const AgentParams = z.object({
  agentId: z
    .string()
    .regex(AGENT_ID)
    .refine((s) => AGENT_ID.test(s) && BigInt(s) <= UINT256_MAX),
});

export const webRoutes: FastifyPluginAsync<{ reads?: AgentReads; ttlMs?: number }> = async (base, opts) => {
  const app = base.withTypeProvider<ZodTypeProvider>();
  const reads = opts.reads ?? chainReads;
  // Not-found is cached too, so unknown ids cannot be used to fan out RPC calls.
  const agent = keyedCache((id: string) => loadAgent(BigInt(id), reads), { max: 500, ttlMs: opts.ttlMs ?? AGENT_TTL_MS });

  app.get('/agents/:agentId', { config: { rateLimit: { max: 30, timeWindow: '1 minute' } }, schema: { params: AgentParams } }, async (req, reply) => {
    let v;
    try {
      v = await agent(req.params.agentId);
    } catch (e) {
      req.log.warn({ agentId: req.params.agentId, err: errMsg(e) }, 'erc8004 agent read failed');
      return fail(reply, 502, 'CHAIN_UNAVAILABLE', 'Agent registry read failed; retry shortly');
    }
    if (!v) return fail(reply, 404, 'AGENT_NOT_FOUND', 'No ERC-8004 agent with this id');
    return ok(reply, v);
  });
};
