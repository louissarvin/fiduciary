import jwt from 'jsonwebtoken';
import type { FastifyReply, FastifyRequest } from 'fastify';
import { env } from '../config/main-config.ts';
import { fail } from '../utils/errorHandler.ts';

/** Admin-only routes (decide, close). Token: HS256, sub "admin", aud "fiduciary"; mint with scripts/admin-token.ts. */
export async function adminAuth(req: FastifyRequest, reply: FastifyReply) {
  const h = req.headers.authorization;
  if (!h?.startsWith('Bearer ')) return fail(reply, 401, 'UNAUTHORIZED', 'Missing bearer token');
  try {
    const p = jwt.verify(h.slice(7), env.JWT_SECRET, { algorithms: ['HS256'], audience: 'fiduciary' }) as jwt.JwtPayload;
    if (p.sub !== 'admin') return fail(reply, 403, 'FORBIDDEN', 'Admin only');
  } catch {
    return fail(reply, 401, 'UNAUTHORIZED', 'Invalid or expired token');
  }
}
