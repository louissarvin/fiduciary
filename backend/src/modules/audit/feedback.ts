import { createHmac } from 'node:crypto';
import ipaddr from 'ipaddr.js';
import { z } from 'zod';
import { env } from '../../config/main-config.ts';
import { prisma, Prisma } from '../../lib/prisma.ts';

/** The 2-question validation prompt every opinion carries (BUILD_PLAN section 7). */
export const FEEDBACK_QUESTIONS = [
  'How useful was this opinion? 1 (not at all) to 5 (it changed a decision)',
  'Would you pay $1 again for the next audit? yes or no',
] as const;

// Short forms for the OPINIONS message, which must fit one 1024-byte HCS chunk.
export const FEEDBACK_SHORT = ['useful 1-5', 'wouldPay yes/no'] as const;

export const NOTE_MAX = 280;
// Bounds spam on one audit; real validation never needs more.
export const MAX_REPLIES_PER_AUDIT = 50;

const yesNo = z.union([z.boolean(), z.enum(['yes', 'no']).transform((v) => v === 'yes')]);
// Control characters are stripped so a note can never break the log table or a terminal.
const note = z.string().max(NOTE_MAX).transform((s) => s.replace(/[\u0000-\u001f\u007f]/g, ' ').trim());

export const FeedbackBody = z
  .object({ useful: z.number().int().min(1).max(5), wouldPay: yesNo, note: note.optional() })
  .strict();
export type FeedbackInput = z.output<typeof FeedbackBody>;

export const feedbackUrl = (auditId: string) => `${env.PUBLIC_URL.replace(/\/$/, '')}/audit/${auditId}/feedback`;

/** Prompt shown with an opinion; null until an opinion exists. */
export function feedbackPrompt(auditId: string, hasOpinion: boolean) {
  if (!hasOpinion) return null;
  return {
    questions: FEEDBACK_QUESTIONS,
    answer: {
      method: 'POST' as const,
      url: feedbackUrl(auditId),
      body: { useful: '1 to 5', wouldPay: 'yes | no', note: `optional, up to ${NOTE_MAX} characters` },
      cost: 'free',
    },
  };
}

// Keyed so the stored value cannot be reversed by hashing the IPv4 space; domain-separated from JWT use.
const clientKey = createHmac('sha256', env.JWT_SECRET).update('fiduciary.feedback/1').digest();
/** One client = one IPv4 address or one IPv6 /64 (a single host routinely owns a whole /64). */
export function clientPrefix(ip: string) {
  if (!ipaddr.isValid(ip)) return ip;
  const a = ipaddr.process(ip);
  if (a.kind() === 'ipv4') return a.toString();
  return `${(a as ipaddr.IPv6).parts.slice(0, 4).map((p) => p.toString(16)).join(':')}::/64`;
}
export const clientHash = (ip: string) => createHmac('sha256', clientKey).update(clientPrefix(ip)).digest('hex').slice(0, 32);

export type SaveResult = { status: 'saved' | 'updated' } | { status: 'not_found' | 'no_opinion' | 'full' | 'unavailable' };

/** One reply per client per audit; a repeat overwrites the earlier answer. */
export async function saveFeedback(auditId: string, ip: string, f: FeedbackInput): Promise<SaveResult> {
  const audit = await prisma.audit.findUnique({ where: { id: auditId }, select: { status: true, opinion: true } });
  if (!audit) return { status: 'not_found' };
  if (audit.status !== 'done' || !audit.opinion) return { status: 'no_opinion' };
  const client = clientHash(ip);
  const data = { useful: f.useful, wouldPay: f.wouldPay, note: f.note || null };
  try {
    const prior = await prisma.auditFeedback.findUnique({ where: { auditId_client: { auditId, client } }, select: { id: true } });
    if (prior) {
      await prisma.auditFeedback.update({ where: { id: prior.id }, data });
      return { status: 'updated' };
    }
    if ((await prisma.auditFeedback.count({ where: { auditId } })) >= MAX_REPLIES_PER_AUDIT) return { status: 'full' };
    await prisma.auditFeedback.create({ data: { auditId, client, ...data } });
    return { status: 'saved' };
  } catch (e) {
    // P2021: table missing until the AuditFeedback migration is deployed. P2002: a concurrent first reply won.
    if (e instanceof Prisma.PrismaClientKnownRequestError && e.code === 'P2021') return { status: 'unavailable' };
    if (e instanceof Prisma.PrismaClientKnownRequestError && e.code === 'P2002') {
      await prisma.auditFeedback.update({ where: { auditId_client: { auditId, client } }, data });
      return { status: 'updated' };
    }
    throw e;
  }
}
