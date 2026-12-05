import type { FastifyBaseLogger } from 'fastify';

// node-cron prints coloured non-JSON warnings on overlap skips; route them into pino.
export const cronLogger = (log: FastifyBaseLogger) => ({
  info: (m: string) => log.debug(m),
  warn: (m: string) => log.debug(m),
  error: (m: string | Error, e?: Error) => log.error({ err: e ?? m }, 'cron'),
  debug: (m: string | Error) => log.debug(String(m)),
});
