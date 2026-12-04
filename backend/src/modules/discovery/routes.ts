import type { FastifyPluginAsync, FastifyReply } from 'fastify';
import { AGENT_IMAGE_SVG, agentDescriptor, registrationFile } from './identity.ts';
import { ucpProfile } from './ucp.ts';

// Public metadata for crawlers and other agents: any origin may read it.
const send = (reply: FastifyReply, doc: unknown) =>
  reply.header('access-control-allow-origin', '*').header('cache-control', 'public, max-age=300').type('application/json').send(doc);

/** Raw well-known documents (no envelope): their consumers expect the bare standard shape. */
export const discoveryRoutes: FastifyPluginAsync = async (app) => {
  app.get('/.well-known/ucp', async (_req, reply) => send(reply, ucpProfile()));
  app.get('/.well-known/agent.json', async (_req, reply) => send(reply, agentDescriptor()));
  app.get('/.well-known/agent-registration.json', async (_req, reply) => send(reply, registrationFile()));
  // Static SVG: a CSP sandbox keeps it inert if opened directly from the API origin.
  app.get('/agent-image.svg', async (_req, reply) =>
    reply
      .header('access-control-allow-origin', '*')
      .header('cache-control', 'public, max-age=86400')
      .header('content-security-policy', "default-src 'none'; style-src 'unsafe-inline'; sandbox")
      .type('image/svg+xml')
      .send(AGENT_IMAGE_SVG),
  );
};
