import { env } from '../../config/main-config.ts';
import { prisma, Prisma } from '../../lib/prisma.ts';
import type { TopicMessage } from '../../lib/hedera/mirror.ts';
import { fromChunkInfo, isAccountId, toMirrorTxId } from '../../lib/hedera/ids.ts';
import { scanTopic, tsNanos } from '../../lib/hedera/scan.ts';
import { isNoticeConsent, isPetitionConsent } from './policy.ts';
import { withLock, type Log } from './lock.ts';
import { WATCHED } from './claims.ts';

export type ConsentKind = 'PETITION' | 'CLOSE' | 'ENROLL';
export type ConsentRef = { kind: ConsentKind; agent: string | null; agentId: string | null; caseId: string | null };

const WORKER_PAGES = 50;
const INLINE_PAGES = 5;
const FIRST_SCAN_BACK_SEC = 3_600;
const AGENT_ID = /^\d{1,30}$/;
const CASE_ID = /^[A-Za-z0-9_-]{1,64}$/;

const parse = (text: string): Record<string, unknown> | null => {
  try {
    const v = JSON.parse(text);
    return v && typeof v === 'object' && !Array.isArray(v) ? v : null;
  } catch {
    return null;
  }
};

/** Coarse shape match for storage; each reader re-validates the body it needs. */
export function classifyConsent(body: Record<string, unknown> | null): ConsentRef | null {
  if (!body || body.approve === false) return null;
  if (body.decision === 'CLOSE') return typeof body.caseId === 'string' && CASE_ID.test(body.caseId) ? { kind: 'CLOSE', agent: null, agentId: null, caseId: body.caseId } : null;
  const agent = body.agent ?? body.account;
  if (typeof agent !== 'string' || !isAccountId(agent)) return null;
  if (body.decision === 'ENROLL') {
    const id = typeof body.agentId === 'number' ? String(body.agentId) : body.agentId;
    return body.approve === true && typeof id === 'string' && AGENT_ID.test(id) ? { kind: 'ENROLL', agent, agentId: id, caseId: null } : null;
  }
  return isPetitionConsent(body, agent, Number(body.petition ?? 0)) ? { kind: 'PETITION', agent, agentId: null, caseId: null } : null;
}


/** Stores consents worth keeping: petitions for watched agents, closes for open cases, every well-formed enroll. */
async function storePage(topicId: string, msgs: TopicMessage[]) {
  const found: (ConsentRef & { m: TopicMessage; body: Record<string, unknown> })[] = [];
  for (const m of msgs) {
    // Consents are tiny; chunked messages are not accepted.
    if ((m.chunk_info?.total ?? 1) !== 1) continue;
    const body = parse(Buffer.from(m.message, 'base64').toString('utf8'));
    const ref = classifyConsent(body);
    if (ref) found.push({ ...ref, m, body: body! });
  }
  if (!found.length) return;
  const agents = [...new Set(found.flatMap((f) => (f.kind === 'PETITION' && f.agent ? [f.agent] : [])))];
  const caseIds = [...new Set(found.flatMap((f) => (f.caseId ? [f.caseId] : [])))];
  const [active, cases] = await Promise.all([
    agents.length ? prisma.enrollment.findMany({ where: { account: { in: agents }, status: { in: [...WATCHED] } }, select: { account: true } }) : [],
    caseIds.length ? prisma.case.findMany({ where: { id: { in: caseIds }, status: { notIn: ['CLOSED', 'FAILED'] } }, select: { id: true } }) : [],
  ]);
  const okAgents = new Set(active.map((a) => a.account));
  const okCases = new Set(cases.map((c) => c.id));
  const rows: Prisma.ConsentMessageCreateManyInput[] = found
    .filter((f) => f.kind === 'ENROLL' || (f.kind === 'PETITION' ? okAgents.has(f.agent!) : okCases.has(f.caseId!)))
    .map((f) => ({ topicId, seq: f.m.sequence_number, ts: f.m.consensus_timestamp, payer: f.m.payer_account_id, txId: fromChunkInfo(f.m.chunk_info), kind: f.kind, agent: f.agent, agentId: f.agentId, caseId: f.caseId, body: f.body as Prisma.InputJsonValue }));
  if (rows.length) await prisma.consentMessage.createMany({ data: rows, skipDuplicates: true });
}

/** First scan starts just before the oldest enrollment or case that could still need a consent. */
async function firstScanTs() {
  const [e, k] = await Promise.all([
    prisma.enrollment.findFirst({ where: { status: { in: ['PENDING_PAYMENT', ...WATCHED] } }, orderBy: { createdAt: 'asc' }, select: { createdAt: true } }),
    prisma.case.findFirst({ where: { status: { notIn: ['CLOSED', 'FAILED'] } }, orderBy: { createdAt: 'asc' }, select: { createdAt: true } }),
  ]);
  const ms = Math.min(Date.now() - FIRST_SCAN_BACK_SEC * 1000, e?.createdAt.getTime() ?? Infinity, k?.createdAt.getTime() ?? Infinity);
  return `${Math.floor(ms / 1000) - 120}.000000000`;
}

/** Advances the CONSENT cursor; null when another holder is scanning or no topic is configured. */
export async function scanConsents(log: Log, maxPages = WORKER_PAGES) {
  const topic = env.HCS_CONSENT_TOPIC_ID;
  if (!topic) return null;
  const r = await withLock(`scan:${topic}`, () => scanTopic(topic, { maxPages, initialTs: firstScanTs, onPage: (msgs) => storePage(topic, msgs) }));
  if (r && !r.caughtUp && maxPages === WORKER_PAGES) log.warn({ topic, pages: r.pages, lastTs: r.lastTs }, 'consent scan behind mirror head');
  return r;
}

/** Catches up a little before a request-time lookup; lookups still read whatever is stored. */
const refresh = (log: Log) => scanConsents(log, INLINE_PAGES).catch((e: unknown) => log.warn({ err: (e as Error).message }, 'inline consent scan failed'));

const stored = async (where: Prisma.ConsentMessageWhereInput, sinceTs: string | null) => {
  const rows = await prisma.consentMessage.findMany({ where, orderBy: { seq: 'asc' }, take: 200 });
  const floor = sinceTs ? tsNanos(sinceTs) : 0n;
  // Rows stored before the switch to mirror form hold the SDK form (`0.0.x@secs.nanos`).
  return rows.filter((r) => tsNanos(r.ts) >= floor).map((r) => ({ ...r, txId: r.txId && (toMirrorTxId(r.txId) ?? r.txId) }));
};

/** Owner-paid petition consent at or after the PETITION. */
export async function findPetitionConsent(agent: string, ownerAccount: string, petition: { ts: string; hcsSeq: number }) {
  const rows = await stored({ kind: 'PETITION', agent, payer: ownerAccount }, petition.ts);
  const hit = rows.find((r) => isPetitionConsent(r.body as Record<string, unknown>, agent, petition.hcsSeq));
  return hit ? { tsSec: Number(tsNanos(hit.ts) / 1_000_000_000n), txId: hit.txId } : null;
}

/** Owner-paid notice consent at or after a missed-heartbeat notice. */
export async function findNoticeConsent(agent: string, ownerAccount: string, noticeTs: string) {
  const rows = await stored({ kind: 'PETITION', agent, payer: ownerAccount }, noticeTs);
  const hit = rows.find((r) => isNoticeConsent(r.body as Record<string, unknown>, agent));
  return hit ? { tsSec: Number(tsNanos(hit.ts) / 1_000_000_000n), txId: hit.txId } : null;
}

/** Owner-paid `{t:"CONSENT", decision:"ENROLL", agent, agentId, approve:true}` binding the identity to the account. */
export async function findEnrollConsent(agent: string, agentId: string, ownerAccount: string, log: Log) {
  await refresh(log);
  const [hit] = await stored({ kind: 'ENROLL', agent, agentId, payer: ownerAccount }, null);
  return hit ? { ts: hit.ts, seq: hit.seq, txId: hit.txId } : null;
}

/** Owner-paid close consents for a case at or after `sinceTs`, oldest first. */
export async function closeConsents(caseId: string, ownerAccount: string, sinceTs: string, log: Log) {
  await refresh(log);
  return stored({ kind: 'CLOSE', caseId, payer: ownerAccount }, sinceTs);
}
