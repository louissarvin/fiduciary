import { Prisma } from '../../lib/prisma.ts';

// Statuses covered by the partial unique index Enrollment_agentId_live_key.
export const LIVE_ENROLLMENT = ['PENDING_PAYMENT', 'ACTIVE', 'NOTICE', 'IN_CASE'] as const;
// Enrollments the trigger worker evaluates and heartbeats apply to.
export const WATCHED = ['ACTIVE', 'NOTICE'] as const;

const SERIALIZABLE_TRIES = 4;

const isWriteConflict = (e: unknown) => e instanceof Prisma.PrismaClientKnownRequestError && e.code === 'P2034';

/** Reruns a serializable transaction that Postgres aborted for a write conflict (Prisma P2034). */
export async function retrySerializable<T>(fn: () => Promise<T>, tries = SERIALIZABLE_TRIES): Promise<T> {
  for (let i = 1; ; i++) {
    try {
      return await fn();
    } catch (e) {
      if (!isWriteConflict(e) || i >= tries) throw e;
      await Bun.sleep(20 * i + Math.floor(Math.random() * 20));
    }
  }
}
