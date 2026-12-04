import { auditSource, selfMembers } from './constants.ts';
import { prisma, Prisma } from '../../lib/prisma.ts';
import { consolidate, fetchBooks, membersOf, type Books } from './books.ts';
import { relatedCore } from './graph.ts';
import { finalize, readLedger, reconcileLlm, reconcileRules, type Reconciliation } from './ledger.ts';
import { MirrorRun } from './mirrorRun.ts';
import { BASIS_TEXT, ADVERSE_BASIS, decideOpinion, type Figures, type OpinionKind } from './opinion.ts';
import { findPatterns, type Patterns } from './patterns.ts';
import { bookFeedbackFee, bookPublishFee, canonical, opinionMessage, postFeedback, publishOpinion, sha256 } from './publish.ts';
import { testBuy as runTestBuy, type TestBuy } from './testBuy.ts';
import { feedbackUrl } from './feedback.ts';
import { trail } from '../../lib/hedera/auditTrail.ts';
import { buildFeedbackFile, feedbackFileUrl, feedbackHash, feedbackSkipReason, feedbackValue } from '../reputation/file.ts';
import { ensureFeedbackFile } from '../reputation/store.ts';

export type Finding = { code: string; score: number | null; detail: string };
export type Hashes = { books: string; patterns: string; reconciliation: string; report: string };

/** `members` (with `account` first) audits several accounts as one consolidated entity. */
export type AuditInput = { account: string; members?: string[]; agentId?: string | null; ledgerTopicId?: string | null; endpointUrl?: string | null };

export type AuditResult = {
  status: 'tied' | 'untied';
  books: Books;
  patterns: Patterns | null;
  reconciliation: Reconciliation | null;
  testBuy: TestBuy | null;
  opinion: OpinionKind | null;
  basis: string[];
  figures: Figures | null;
  findings: Finding[];
  hashes: Hashes | null;
  model: string | null;
  run: { mirrorCalls: number; cacheHits: number; ms: number };
};

type Log = { info: (o: object, m: string) => void; warn: (o: object, m: string) => void; error: (o: object, m: string) => void };
const stderrLog: Log = {
  info: (o, msg) => process.stderr.write(`${JSON.stringify({ level: 'info', msg, ...o })}\n`),
  warn: (o, msg) => process.stderr.write(`${JSON.stringify({ level: 'warn', msg, ...o })}\n`),
  error: (o, msg) => process.stderr.write(`${JSON.stringify({ level: 'error', msg, ...o, err: String((o as { err?: unknown }).err ?? '') })}\n`),
};

function collectFindings(basis: string[], pat: Patterns, rec: Reconciliation | null, tb: TestBuy | null): Finding[] {
  const adverse = new Set<string>(ADVERSE_BASIS);
  const out: Finding[] = [...basis]
    .sort((a, b) => Number(adverse.has(b)) - Number(adverse.has(a)))
    .map((code) => ({ code, score: null, detail: BASIS_TEXT[code] ?? code }));
  for (const f of [...pat.findings].sort((a, b) => b.score - a.score)) if (f.score > 0) out.push({ code: f.code, score: f.score, detail: `risk signal: ${f.detail}` });
  if (rec) {
    if (rec.topic.foreignMessages) out.push({ code: 'LEDGER_FOREIGN_MESSAGES', score: null, detail: `${rec.topic.foreignMessages} ledger messages were written by other accounts and ignored` });
    if (rec.seqGaps.length) out.push({ code: 'LEDGER_SEQ_GAPS', score: null, detail: `missing ledger seq ${rec.seqGaps.slice(0, 5).join(', ')}` });
    if (rec.topic.adminKeySet) out.push({ code: 'LEDGER_TOPIC_MUTABLE', score: null, detail: 'the ledger topic has an admin key and can be deleted' });
    if (rec.topic.incompleteChunkGroups) out.push({ code: 'LEDGER_INCOMPLETE_CHUNKS', score: null, detail: `${rec.topic.incompleteChunkGroups} chunked messages never completed` });
    if (rec.llm.error) out.push({ code: 'LEDGER_LLM_UNAVAILABLE', score: null, detail: 'unresolved ledger entries were left unresolved (model unavailable)' });
  }
  if (tb) out.push({ code: `TEST_BUY_${tb.status}`, score: null, detail: tb.reason ?? (tb.delivered ? `endpoint delivered ${tb.contentType ?? 'a response'} in ${tb.latencyMs} ms` : `http ${tb.httpStatus}`) });
  return out;
}

async function loadBooks(run: MirrorRun, input: AuditInput) {
  const ids = [input.account, ...(input.members ?? []).filter((m) => m !== input.account)];
  if (ids.length === 1) return fetchBooks(run, input.account);
  return consolidate(await Promise.all(ids.map((id) => fetchBooks(run, id))));
}

/**
 * Runs the full audit of one account (or a consolidated set) against the live mirror. No DB writes except the Origin cache
 * and the test-buy cost; publishing is left to `runAudit`.
 */
export async function auditAccount(
  input: AuditInput,
  opts: { priorTestBuy?: TestBuy | null; onTestBuy?: (tb: TestBuy) => Promise<void> } = {},
): Promise<AuditResult> {
  const t0 = performance.now();
  const run = new MirrorRun();
  const stats = () => ({ mirrorCalls: run.calls, cacheHits: run.hits, ms: Math.round(performance.now() - t0) });
  const books = await loadBooks(run, input);
  if (!books.tied) {
    const off = Object.entries(books.tieOut).filter(([, t]) => !t.ok).map(([a, t]) => `${a}: books ${t.books} vs live ${t.live}`);
    return {
      status: 'untied', books, patterns: null, reconciliation: null, testBuy: null, opinion: null, basis: [], figures: null,
      findings: [{ code: 'TIE_OUT_FAILED', score: null, detail: `books do not tie to the live balance (${off.join('; ')}); no opinion issued` }],
      hashes: null, model: null, run: stats(),
    };
  }

  let rec: Reconciliation | null = null;
  if (input.ledgerTopicId) {
    const ledger = await readLedger(run, input.ledgerTopicId, membersOf(books));
    const state = reconcileRules(books, ledger);
    rec = finalize(books, ledger, state, await reconcileLlm(books, state));
  }
  const core = await relatedCore(run, books, rec?.internalPayers ?? []);
  const patterns = await findPatterns(run, books, core);

  let tb = opts.priorTestBuy ?? null;
  if (input.endpointUrl && !tb) {
    tb = await runTestBuy(input.endpointUrl, input.account);
    await opts.onTestBuy?.(tb);
  }

  const { opinion, basis, figures } = decideOpinion(books, patterns, rec);
  const findings = collectFindings(basis, patterns, rec, tb);
  const part = { books: sha256(canonical(books)), patterns: sha256(canonical(patterns)), reconciliation: sha256(canonical(rec)) };
  const report = sha256(canonical({ account: books.account, window: books.window, opinion, basis, figures, findings, hashes: part }));
  return {
    status: 'tied', books, patterns, reconciliation: rec, testBuy: tb, opinion, basis, figures, findings,
    hashes: { ...part, report }, model: rec?.llm.model ?? null, run: stats(),
  };
}

// Prisma needs DbNull, not null, to clear a nullable Json column.
const json = (v: unknown) => (v === null || v === undefined ? Prisma.DbNull : (v as Prisma.InputJsonValue));

/** Worker entry: audit, persist, then publish once (idempotent across retries via opinionSeq / feedbackTx). */
export async function runAudit(auditId: string, log: Log = stderrLog) {
  const a = await prisma.audit.findUnique({ where: { id: auditId } });
  if (!a || a.status !== 'running') return;
  const members = selfMembers(a.feeTxId);
  const r = await auditAccount(
    { account: a.account, members: members.length > 1 ? members : undefined, agentId: a.agentId, ledgerTopicId: a.ledgerTopicId, endpointUrl: a.endpointUrl },
    {
      priorTestBuy: (a.testBuy as TestBuy | null) ?? null,
      onTestBuy: async (tb) => void (await prisma.audit.update({ where: { id: auditId }, data: { testBuy: json(tb) } })),
    },
  );
  log.info({ auditId, account: a.account, status: r.status, opinion: r.opinion, ...r.run }, 'audit computed');

  if (r.status === 'untied') {
    await prisma.audit.update({ where: { id: auditId }, data: { status: 'untied', books: json(r.books), findings: json(r.findings), finishedAt: new Date(), lastError: null } });
    return;
  }

  await prisma.audit.update({
    where: { id: auditId },
    data: {
      books: json(r.books), patterns: json(r.patterns), reconciliation: json(r.reconciliation), testBuy: json(r.testBuy),
      opinion: r.opinion, figures: json(r.figures), findings: json(r.findings), hashes: json(r.hashes), model: r.model,
    },
  });

  let seq = a.opinionSeq;
  const findings = [...r.findings];
  const agentId = a.agentId;
  await publishThenFinish({
    opinion:
      seq === null
        ? async () => {
            const msg = opinionMessage({
              auditId, account: a.account, source: auditSource(a.feeTxId), members: members.length > 1 ? members : undefined, opinion: r.opinion!, figures: r.figures!, findings: r.findings.map((f) => f.code),
              hashes: r.hashes!, model: r.model, ts: new Date().toISOString(), feedbackUrl: feedbackUrl(auditId),
            });
            const pub = await publishOpinion(msg);
            seq = pub.seq;
            await prisma.audit.update({ where: { id: auditId }, data: { opinionSeq: pub.seq, opinionTxId: pub.txId } });
            return pub.txId;
          }
        : null,
    feedback:
      agentId && !a.feedbackTx
        ? async () => {
            const notRecorded = (why: string) => (findings.push({ code: 'FEEDBACK_NOT_RECORDED', score: null, detail: `ERC-8004 feedback was not recorded: ${why}` }), null);
            const skip = feedbackSkipReason();
            if (skip) {
              log.info({ auditId, agentId, reason: skip }, 'erc8004 feedback skipped');
              return notRecorded(skip);
            }
            let file: string;
            try {
              file = await ensureFeedbackFile(auditId, () =>
                buildFeedbackFile({
                  auditId, agentId, value: feedbackValue(r.patterns?.armsLengthShare), endpoint: a.endpointUrl, payer: a.payer, feeTxId: a.feeTxId,
                  opinion: r.opinion!, reportSha256: r.hashes!.report, createdAt: new Date(),
                }),
              );
            } catch (err) {
              log.error({ err, auditId }, 'feedback file not stored');
              return notRecorded('the feedback file could not be stored');
            }
            // Chain args come from the stored file, so a retry posts exactly what the URI serves.
            const { value } = JSON.parse(file) as { value: number };
            const fb = await postFeedback(agentId, { value, endpoint: a.endpointUrl ?? '', uri: feedbackFileUrl(auditId), hash: feedbackHash(file) });
            if (!fb.tx) return notRecorded(fb.error ?? 'unknown error');
            await prisma.audit.update({ where: { id: auditId }, data: { feedbackTx: fb.tx } });
            // AUDIT_TRAIL: record our own on-chain action; fire-and-forget, never blocks or fails this path.
            trail({ actor: 'AUDITOR', action: 'ERC8004_FEEDBACK', ref: auditId, txIds: [fb.tx], chain: 'hedera' });
            return fb.tx;
          }
        : null,
    bookOpinionFee: (txId) => bookPublishFee(txId, auditId),
    bookFeedbackFee: (tx) => bookFeedbackFee(tx, agentId!),
    done: async () => {
      await prisma.audit.update({ where: { id: auditId }, data: { status: 'done', findings: json(findings), finishedAt: new Date(), lastError: null } });
      log.info({ auditId, opinion: r.opinion, opinionSeq: seq }, 'audit published');
    },
    warn: (err, msg) => log.warn({ err, auditId }, msg),
  });
}

export type Publication = {
  /** Publishes and persists the opinion; resolves to its tx id. Null when a prior attempt already published. */
  opinion: (() => Promise<string>) | null;
  /** Posts and persists ERC-8004 feedback; resolves to its tx, or null when it was not recorded. */
  feedback: (() => Promise<string | null>) | null;
  bookOpinionFee: (txId: string) => Promise<unknown>;
  bookFeedbackFee: (tx: string) => Promise<unknown>;
  done: () => Promise<void>;
  warn: (err: unknown, msg: string) => void;
};

/**
 * Opinion, feedback, then done. Each fee booking starts as soon as its tx exists and never gates 'done':
 * the opinion fee polls the mirror for up to 12 s. A crash before booking is caught by the unbooked-fee sweep.
 */
export async function publishThenFinish(p: Publication): Promise<{ fees: Promise<unknown> }> {
  const fees: Promise<unknown>[] = [];
  const book = (run: () => Promise<unknown>, msg: string) => fees.push(Promise.resolve().then(run).catch((err: unknown) => p.warn(err, msg)));
  if (p.opinion) {
    const tx = await p.opinion();
    book(() => p.bookOpinionFee(tx), 'opinion fee booking failed');
  }
  if (p.feedback) {
    const tx = await p.feedback();
    if (tx) book(() => p.bookFeedbackFee(tx), 'feedback fee booking failed');
  }
  await p.done();
  return { fees: Promise.all(fees) };
}
