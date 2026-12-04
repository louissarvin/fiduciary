import { env } from '../../config/main-config.ts';
import { prisma, Prisma } from '../../lib/prisma.ts';
import { AUDITOR, TRUSTEE } from '../../lib/hedera/operators.ts';
import { hashscanAccount, hashscanTopicMessage, hashscanTx } from '../../lib/hedera/ids.ts';
import { runAudit } from '../audit/pipeline.ts';
import { SELF_PREFIX, auditSource, selfFeeTxId, selfMembers } from '../audit/constants.ts';

export const isSelfAudit = (feeTxId: string) => auditSource(feeTxId) === 'SELF';

export const SELF_LABEL =
  'Self-audit: Fiduciary runs its own audit engine on its operating accounts, consolidated as one entity. Nobody paid for it and the auditee is the auditor, so read it as disclosure, not independent assurance.';

// Estates are not members: they hold a debtor's money in trust for its creditors (spec 03), not Fiduciary's.
const MEMBERS = () => [AUDITOR.id, TRUSTEE.id];

type Log = { info: (o: object, m: string) => void; warn: (o: object, m: string) => void; error: (o: object, m: string) => void };

/**
 * One consolidated audit of AUDITOR + TRUSTEE against the LEDGER topic, published to OPINIONS like any other.
 * No agentId (no ERC-8004 self-feedback) and no endpoint (a test buy would pay ourselves).
 */
export async function runSelfAudit(log: Log) {
  const members = MEMBERS();
  const a = await prisma.audit.create({
    data: {
      account: members[0]!, agentId: null, ledgerTopicId: env.HCS_LEDGER_TOPIC_ID ?? null, endpointUrl: null,
      payer: members[0]!, feeTxId: selfFeeTxId(members), status: 'running', attempts: 1, lockedAt: new Date(),
    },
  });
  try {
    await runAudit(a.id, log);
  } catch (err) {
    // Same recovery as the audit queue: requeue, and the audit worker retries it after the lease (members ride in feeTxId).
    log.error({ err, auditId: a.id }, 'self-audit failed');
    await prisma.audit.update({ where: { id: a.id }, data: { status: 'queued', lastError: String((err as Error).message ?? err).slice(0, 500), lockedAt: null } });
  }
  const r = await prisma.audit.findUniqueOrThrow({ where: { id: a.id }, select: { status: true, opinion: true } });
  return { auditId: a.id, members, status: r.status, opinion: r.opinion };
}

type AuditRow = Prisma.AuditGetPayload<object>;

/** Public view of a self-audit for /books; never raw books, payer or internal errors. */
export function presentSelfAudit(a: AuditRow) {
  const base = env.PUBLIC_URL.replace(/\/$/, '');
  const topic = env.HCS_OPINIONS_TOPIC_ID;
  const members = selfMembers(a.feeTxId);
  return {
    source: auditSource(a.feeTxId),
    label: SELF_LABEL,
    scope: members.length > 1 ? ('CONSOLIDATED' as const) : ('SINGLE' as const),
    members: members.length ? members : [a.account],
    auditId: a.id,
    status: a.status,
    opinion: a.opinion,
    figures: a.figures,
    findings: a.findings,
    hashes: a.hashes,
    ledgerTopicId: a.ledgerTopicId,
    opinionSeq: a.opinionSeq,
    finishedAt: a.finishedAt?.toISOString() ?? null,
    links: {
      audit: `${base}/audit/${a.id}`,
      accounts: (members.length ? members : [a.account]).map(hashscanAccount),
      opinionMessage: topic && a.opinionSeq !== null ? hashscanTopicMessage(topic, a.opinionTxId) : null,
      opinionTx: a.opinionTxId ? hashscanTx(a.opinionTxId) : null,
    },
  };
}

/** Latest published consolidated self-audit; earlier single-account self-audits are not pinned. */
export async function latestSelfAudit() {
  const members = MEMBERS();
  const a = await prisma.audit.findFirst({
    where: { account: members[0]!, status: 'done', feeTxId: { startsWith: `${SELF_PREFIX}${members.join('+')}:` } },
    orderBy: { finishedAt: 'desc' },
  });
  return a ? presentSelfAudit(a) : null;
}
