import type { FastifyPluginAsync } from 'fastify';
import type { ZodTypeProvider } from 'fastify-type-provider-zod';
import { z } from 'zod';
import { fail } from '../../utils/errorHandler.ts';
import { feedbackHash } from './file.ts';
import { loadFeedbackFile } from './store.ts';

const Params = z.object({ auditId: z.string().regex(/^[a-z0-9]{20,32}$/) });

/** EIP-8004 feedback files: the exact stored bytes, whose keccak256 is the on-chain feedbackHash. */
export const reputationRoutes: FastifyPluginAsync<{ load?: typeof loadFeedbackFile }> = async (fastify, opts) => {
  const app = fastify.withTypeProvider<ZodTypeProvider>();
  const load = opts.load ?? loadFeedbackFile;
  app.get('/feedback/:auditId.json', { schema: { params: Params } }, async (req, reply) => {
    const file = await load(req.params.auditId);
    if (!file) return fail(reply, 404, 'NOT_FOUND', 'No feedback file for this audit');
    return reply
      .header('access-control-allow-origin', '*')
      .header('cache-control', 'public, max-age=31536000, immutable')
      .header('etag', `"${feedbackHash(file)}"`)
      .type('application/json; charset=utf-8')
      .send(Buffer.from(file, 'utf8'));
  });
};
