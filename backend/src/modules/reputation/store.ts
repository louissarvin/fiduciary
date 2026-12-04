import { prisma } from '../../lib/prisma.ts';

/** Stores the file on first call only, then returns the stored bytes, so retries post the same hash. */
export async function ensureFeedbackFile(auditId: string, build: () => string): Promise<string> {
  await prisma.audit.updateMany({ where: { id: auditId, feedbackFile: null }, data: { feedbackFile: build() } });
  const file = await loadFeedbackFile(auditId);
  if (!file) throw new Error(`feedback file for ${auditId} was not stored`);
  return file;
}

export async function loadFeedbackFile(auditId: string): Promise<string | null> {
  const a = await prisma.audit.findUnique({ where: { id: auditId }, select: { feedbackFile: true } });
  return a?.feedbackFile ?? null;
}
