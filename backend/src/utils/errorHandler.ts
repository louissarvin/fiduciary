import type { FastifyError, FastifyReply, FastifyRequest } from 'fastify';
import { hasZodFastifySchemaValidationErrors } from 'fastify-type-provider-zod';
import { prisma } from '../lib/prisma.ts';

export const ok = <T>(reply: FastifyReply, data: T, status = 200) => reply.code(status).send({ success: true, error: null, data });

/** Client-facing error. Never carries stacks or internal messages. */
export const fail = (reply: FastifyReply, status: number, code: string, message: string, details?: unknown) =>
  reply.code(status).send({ success: false, error: { code, message, ...(details !== undefined && { details }) }, data: null });

export class HttpError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
    readonly details?: unknown,
  ) {
    super(message);
  }
}

export function errorHandler(err: FastifyError | HttpError, req: FastifyRequest, reply: FastifyReply) {
  if (err instanceof HttpError) return fail(reply, err.status, err.code, err.message, err.details);
  if (hasZodFastifySchemaValidationErrors(err)) {
    return fail(reply, 400, 'VALIDATION_ERROR', 'Invalid request', err.validation.map((v) => ({ path: v.instancePath, message: v.message })));
  }
  const status = err.statusCode && err.statusCode >= 400 && err.statusCode < 600 ? err.statusCode : 500;
  if (status >= 500) {
    req.log.error({ err }, 'unhandled');
    prisma.errorLog
      .create({ data: { errorCode: err.code ?? 'INTERNAL_ERROR', message: err.message.slice(0, 1000), statusCode: status, method: req.method, path: req.routeOptions.url ?? null, userAgent: req.headers['user-agent'] ?? null, ip: req.ip } })
      .catch((e: unknown) => req.log.error({ err: e }, 'error log write failed'));
    return fail(reply, status, 'INTERNAL_ERROR', 'Internal server error');
  }
  return fail(reply, status, err.code ?? 'REQUEST_ERROR', err.message);
}
