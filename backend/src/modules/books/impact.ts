import type { FastifyBaseLogger } from 'fastify';
import { env } from '../../config/main-config.ts';
import { prisma } from '../../lib/prisma.ts';
import { AUDITOR, TRUSTEE } from '../../lib/hedera/operators.ts';
import { getAccount, mirror, paginate, type MirrorTx, type TopicMessage } from '../../lib/hedera/mirror.ts';
import { payerOf } from '../../lib/hedera/ids.ts';
import { feeBearer } from '../audit/books.ts';
import { isSystem } from '../audit/constants.ts';

export type Ours = { auditor: string; trustee: string; estates: Set<string> };
type Bucket = 'auditor' | 'trustee' | 'estates';

/** Mirror-derived counters, folded incrementally so each refresh only reads new transactions. */
export type ImpactState = {
  cursors: Map<string, string>; // account -> last consensus timestamp read
  touched: Set<string>;
  caused: Map<string, Bucket>; // `${transaction_id}|${scheduled}` -> who paid
};

export const newImpactState = (): ImpactState => ({ cursors: new Map(), touched: new Set(), caused: new Map() });

const bucketOf = (acct: string | null, o: Ours): Bucket | null =>
  !acct ? null : acct === o.auditor ? 'auditor' : acct === o.trustee ? 'trustee' : o.estates.has(acct) ? 'estates' : null;

const isOurs = (acct: string, o: Ours) => bucketOf(acct, o) !== null;

/** Folds one mirror record; idempotent, since the same tx shows up under every account it touches. */
export function foldTx(s: ImpactState, t: MirrorTx, o: Ours) {
  // Relayed EVM txs (ERC-8004 feedback) are paid by the relay but charged to, and caused by, the EVM sender.
  const causer = t.name === 'ETHEREUMTRANSACTION' && t.nonce === 0 ? feeBearer(t) : payerOf(t.transaction_id);
  const b = bucketOf(causer, o);
  if (b) s.caused.set(`${t.transaction_id}|${t.scheduled}`, b);
  if (t.result !== 'SUCCESS') return;
  for (const x of [...(t.transfers ?? []), ...(t.token_transfers ?? [])]) {
    if (!isSystem(x.account) && !isOurs(x.account, o)) s.touched.add(x.account);
  }
}

export function causedCounts(s: ImpactState) {
  const c = { total: s.caused.size, auditor: 0, trustee: 0, estates: 0 };
  for (const b of s.caused.values()) c[b]++;
  return c;
}

const PAGES_PER_REFRESH = 30;

/** Reads an account's transactions after its cursor; a long backlog resumes on the next refresh. */
async function readAccount(s: ImpactState, account: string, o: Ours) {
  let from = s.cursors.get(account);
  let op = 'gt';
  if (!from) {
    // order=asc needs a timestamp lower bound; start at creation.
    const a = await getAccount(account);
    if (!a?.created_timestamp) return;
    from = a.created_timestamp;
    op = 'gte';
  }
  const path = `/api/v1/transactions?account.id=${account}&timestamp=${op}:${from}&order=asc&limit=100`;
  for await (const t of paginate<'transactions', MirrorTx>(path, 'transactions', PAGES_PER_REFRESH)) {
    foldTx(s, t, o);
    s.cursors.set(account, t.consensus_timestamp);
  }
}

const TOPICS = () =>
  ({
    LEDGER: env.HCS_LEDGER_TOPIC_ID,
    OPINIONS: env.HCS_OPINIONS_TOPIC_ID,
    DOCKETS: env.HCS_DOCKETS_TOPIC_ID,
    HEARTBEATS: env.HCS_HEARTBEATS_TOPIC_ID,
    CONSENT: env.HCS_CONSENT_TOPIC_ID,
  }) as const;
// Topics only Fiduciary can write to (submit key); the others are open to enrolled agents.
const OWN_TOPICS = ['LEDGER', 'OPINIONS', 'DOCKETS'] as const;

/** Sequence numbers start at 1 with no gaps, so the newest one is the message count. */
async function topicCount(topicId: string) {
  const r = await mirror<{ messages: TopicMessage[] }>(`/api/v1/topics/${topicId}/messages?order=desc&limit=1`);
  return r?.messages[0]?.sequence_number ?? 0;
}

const LIVE_ENROLLMENT = ['ACTIVE', 'NOTICE', 'IN_CASE', 'CLOSED'];

/**
 * Agents writing heartbeats, and owners whose consents bound a live enrollment, touch Fiduciary through its open topics.
 * Any other consent payer is ignored: posting a well-formed message to an open topic is free.
 */
export function topicWriterAccounts(enrolled: { account: string; ownerAccount: string | null }[], consentPayers: { payer: string }[]) {
  const owners = new Set(enrolled.flatMap((e) => (e.ownerAccount ? [e.ownerAccount] : [])));
  return [...enrolled.map((e) => e.account), ...consentPayers.map((c) => c.payer).filter((p) => owners.has(p))];
}

export type Impact = Awaited<ReturnType<typeof computeImpact>>;

export async function computeImpact(s: ImpactState) {
  const [estateRows, enrolled] = await Promise.all([
    prisma.case.findMany({ where: { estateAccount: { not: null } }, select: { estateAccount: true } }),
    // Only enrollments that were paid and activated; unpaid or failed ones cost nothing to create.
    prisma.enrollment.findMany({ where: { status: { in: LIVE_ENROLLMENT } }, distinct: ['account'], select: { account: true, ownerAccount: true } }),
  ]);
  const owners = [...new Set(enrolled.flatMap((e) => (e.ownerAccount ? [e.ownerAccount] : [])))];
  const consent = owners.length ? await prisma.consentMessage.findMany({ where: { payer: { in: owners } }, distinct: ['payer'], select: { payer: true } }) : [];
  const o: Ours = { auditor: AUDITOR.id, trustee: TRUSTEE.id, estates: new Set(estateRows.map((r) => r.estateAccount!)) };
  // Sequential: the mirror client is shared with the audit engine and throttled.
  for (const acct of [o.auditor, o.trustee, ...o.estates]) await readAccount(s, acct, o);

  const hcs: Record<string, { topicId: string; messages: number } | null> = {};
  for (const [name, id] of Object.entries(TOPICS())) hcs[name] = id ? { topicId: id, messages: await topicCount(id) } : null;

  const topicWriters = topicWriterAccounts(enrolled, consent);
  // Refiltered: an estate may have been folded as a counterparty before its case recorded it.
  const touched = new Set([...s.touched, ...topicWriters].filter((a) => !isSystem(a) && !isOurs(a, o)));
  return {
    asOf: new Date().toISOString(),
    accountsTouched: touched.size,
    transactionsCaused: causedCounts(s),
    hcs,
    hcsMessagesPublished: OWN_TOPICS.reduce((n, k) => n + (hcs[k]?.messages ?? 0), 0),
    operatorAccounts: { auditor: o.auditor, trustee: o.trustee, estates: o.estates.size },
  };
}

const RETRY_AFTER_MS = 60_000;
const state = newImpactState();
let snapshot: Impact | null = null;
let inflight: Promise<void> | null = null;
let lastFailAt = 0;

/** Single-flight refresh; failures keep the previous snapshot. */
export function refreshImpact(log: Pick<FastifyBaseLogger, 'warn'>): Promise<void> {
  inflight ??= computeImpact(state)
    .then((r) => void (snapshot = r))
    .catch((err: unknown) => {
      lastFailAt = Date.now();
      log.warn({ err }, 'network impact refresh failed');
    })
    .finally(() => (inflight = null));
  return inflight;
}

/** Cached impact for GET /books. A cold cache starts one background refresh; requests never wait on the mirror. */
export function impactSnapshot(log: Pick<FastifyBaseLogger, 'warn'>): Impact | null {
  if (!snapshot && !inflight && Date.now() - lastFailAt > RETRY_AFTER_MS) void refreshImpact(log);
  return snapshot;
}
