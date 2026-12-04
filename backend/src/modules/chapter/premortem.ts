import { randomUUID } from 'node:crypto';
import type { FastifyPluginAsync } from 'fastify';
import type { ZodTypeProvider } from 'fastify-type-provider-zod';
import { z } from 'zod';
import { USDC_TOKEN_ID } from '../../config/main-config.ts';
import { prisma } from '../../lib/prisma.ts';
import { getTopic, mirror, type MirrorAccount, type MirrorTx, type TopicInfo, type TopicMessage } from '../../lib/hedera/mirror.ts';
import { hbarUsdMicro, tinybarToUsdMicro } from '../../lib/pricing.ts';
import { onSettled, paidContext, recordPayment } from '../../lib/x402/server.ts';
import { fail, ok } from '../../utils/errorHandler.ts';
import { legsOf, priceLegs, type Leg } from '../audit/books.ts';
import { accountNum } from '../audit/constants.ts';
import { foldLedger, solvency, type LedgerFold } from '../ledger-fold/fold.ts';
import { premortemRisk } from './policy.ts';
import { ledgerBalance } from './watch.ts';
import { bookFee } from './settle.ts';

const AccountId = z.string().regex(/^0\.0\.\d{1,10}$/);

export const TRAILING_DAYS = 7;
// 1,000 txs keeps the paid handler well under the x402 settle budget; the window shrinks to what was read.
const MAX_PAGES = 10;
const MIN_WINDOW_SEC = 3600;

export const ON_CHAIN_NOTE =
  'No fiduciary.ledger/1 topic was given or enrolled: runway is cash over trailing on-chain outflows; prepaid liability and payables are unknown.';

export const LEDGER_MEMO = 'fiduciary.ledger/1';
// Same page budget as the on-chain path: a premortem must never cost more mirror calls than an audit.
export const LEDGER_PAGES = 10;

/**
 * Verified-but-unsettled payments can be replayed until they expire, and a 4xx never settles, so each payment key
 * may run the handler once. TTL covers the 180 s Hedera validity window plus clock skew.
 */
export class SeenPayments {
  private seen = new Map<string, number>();
  constructor(private ttlMs = 200_000, private max = 50_000) {}

  /** True the first time a key is presented within its TTL. */
  claim(key: string, now = Date.now()) {
    for (const [k, exp] of this.seen) {
      if (exp > now && this.seen.size < this.max) break;
      this.seen.delete(k);
    }
    const exp = this.seen.get(key);
    if (exp !== undefined && exp > now) return false;
    this.seen.delete(key);
    this.seen.set(key, now + this.ttlMs);
    return true;
  }
}
const seen = new SeenPayments();

/** Why a topic cannot be an agent ledger, or null. Private (submit key) topics only, so nobody else can pad it. */
export function ledgerTopicProblem(t: TopicInfo | null): { code: string; message: string } | null {
  if (!t) return { code: 'LEDGER_NOT_FOUND', message: 'Ledger topic not found' };
  if (!(t.memo ?? '').startsWith(LEDGER_MEMO)) return { code: 'NOT_A_LEDGER', message: `Topic memo is not ${LEDGER_MEMO}` };
  if (!t.submit_key) return { code: 'LEDGER_UNAUTHENTICATED', message: 'Ledger topic has no submit key' };
  return null;
}

/** Ledger messages, oldest first, at most LEDGER_PAGES pages; null if the first page has nothing paid by the agent. */
async function readLedger(topicId: string, account: string) {
  const msgs: TopicMessage[] = [];
  let next: string | null = `/api/v1/topics/${topicId}/messages?order=asc&limit=100`;
  for (let n = 0; next && n < LEDGER_PAGES; n++) {
    const body: { messages: TopicMessage[]; links?: { next: string | null } } | null = await mirror(next);
    if (!body) break;
    if (n === 0 && !body.messages.some((m) => m.payer_account_id === account)) return null;
    msgs.push(...body.messages);
    next = body.links?.next ?? null;
  }
  return { msgs, truncated: !!next };
}

/** Checked and capped ledger fold; a reason instead when the topic is not this agent's ledger. */
export async function loadLedger(topicId: string, account: string): Promise<{ fold: LedgerFold } | { code: string; message: string }> {
  const problem = ledgerTopicProblem(await getTopic(topicId));
  if (problem) return problem;
  const r = await readLedger(topicId, account);
  if (!r) return { code: 'NO_LEDGER_ENTRIES', message: `No messages paid by ${account} at the start of ${topicId}` };
  const fold = foldLedger(r.msgs, account);
  if (fold.counts.counted === 0) return { code: 'NO_LEDGER_ENTRIES', message: `No fiduciary.ledger/1 entries paid by ${account} on ${topicId}` };
  if (r.truncated) fold.issues.unshift(`ledger read capped at ${LEDGER_PAGES * 100} messages; later entries not folded`);
  return { fold };
}

onSettled('PREMORTEM', (id, txId) => bookFee('PREMORTEM', id, txId, 'PREMORTEM'));

/** Runway from the last heartbeat, else from free cash and the agent's own burn rate. */
const runwayOf = (reported: number | null, free: bigint, burnPerDay: string | null) => {
  if (reported !== null) return reported;
  if (!burnPerDay || BigInt(burnPerDay) === 0n) return null;
  if (free <= 0n) return 0;
  return Number((free * 24n * 100n) / BigInt(burnPerDay)) / 100;
};

/** Runway in hours = cash / hourly outflow over the window actually read. Null when nothing left the account. */
export function onChainRunway(i: { cashUsdMicro: bigint; legs: Leg[]; fromSec: number; nowSec: number }) {
  const out = i.legs.filter((l) => l.dir === 'OUT').reduce((s, l) => s + BigInt(l.usdMicro ?? '0'), 0n);
  const inflow = i.legs.filter((l) => l.dir === 'IN').reduce((s, l) => s + BigInt(l.usdMicro ?? '0'), 0n);
  const windowSec = BigInt(Math.max(MIN_WINDOW_SEC, Math.floor(i.nowSec - i.fromSec)));
  const runwayHours = out === 0n ? null : i.cashUsdMicro <= 0n ? 0 : Number((i.cashUsdMicro * windowSec * 100n) / (out * 3600n)) / 100;
  return { runwayHours, outflowUsdMicro: out.toString(), inflowUsdMicro: inflow.toString(), windowHours: Number(windowSec) / 3600 };
}

/** Trailing transactions newest first; `fromSec` is where coverage really starts if the page cap cut it short. */
async function trailingTxs(account: string, startSec: number) {
  const txs: MirrorTx[] = [];
  let next: string | null = `/api/v1/transactions?account.id=${account}&timestamp=gte:${startSec}.000000000&order=desc&limit=100`;
  for (let n = 0; next && n < MAX_PAGES; n++) {
    const body: { transactions: MirrorTx[]; links?: { next: string | null } } | null = await mirror(next);
    if (!body) break;
    txs.push(...body.transactions);
    next = body.links?.next ?? null;
  }
  const truncated = !!next;
  const fromSec = truncated && txs.length ? Number(txs[txs.length - 1]!.consensus_timestamp) : startSec;
  return { txs, truncated, fromSec };
}

export async function onChainPremortem(acct: MirrorAccount, nowSec = Date.now() / 1000) {
  const created = Number(acct.created_timestamp);
  const startSec = Math.max(Math.floor(nowSec - TRAILING_DAYS * 86_400), Math.floor(created));
  const [{ txs, truncated, fromSec }, { microUsdPerHbar }] = await Promise.all([trailingTxs(acct.account, startSec), hbarUsdMicro()]);
  const legs = priceLegs(txs.flatMap((t) => legsOf(t, acct.account)), microUsdPerHbar);
  const usdc = BigInt(acct.balance.tokens.find((t) => t.token_id === USDC_TOKEN_ID)?.balance ?? 0);
  const cash = usdc + tinybarToUsdMicro(BigInt(acct.balance.balance), microUsdPerHbar);
  const r = onChainRunway({ cashUsdMicro: cash, legs, fromSec, nowSec });
  return {
    basis: 'ON_CHAIN_ONLY' as const,
    basisNote: ON_CHAIN_NOTE,
    asset: 'USDC' as const,
    runwayHours: r.runwayHours,
    prepaidLiability: null,
    payables: null,
    cash: cash.toString(),
    freeCash: null,
    risk: premortemRisk({ runwayHours: r.runwayHours, freeCashAtomic: cash, owedAtomic: 0n, foreignOrInvalid: 0 }),
    trailing: { windowHours: r.windowHours, outflowUsdMicro: r.outflowUsdMicro, inflowUsdMicro: r.inflowUsdMicro, transactions: txs.length, truncated },
    ledgerTopicId: null,
    customers: null,
    lastHeartbeatTs: null,
    petitionFiled: null,
    issues: [] as string[],
  };
}

async function ledgerPremortem(accountId: string, ledgerTopicId: string, fold: LedgerFold) {
  const sol = solvency(fold, await ledgerBalance(accountId, fold.asset));
  const runwayHours = runwayOf(fold.runwayHours, BigInt(sol.freeCashAtomic), fold.lastHeartbeat?.burnPerDayAtomic ?? null);
  return {
    basis: 'LEDGER' as const,
    asset: fold.asset,
    runwayHours,
    prepaidLiability: fold.prepaidLiabilityAtomic,
    payables: fold.payablesAtomic,
    cash: sol.balanceAtomic,
    freeCash: sol.freeCashAtomic,
    risk: premortemRisk({ runwayHours, freeCashAtomic: BigInt(sol.freeCashAtomic), owedAtomic: BigInt(sol.owedAtomic), foreignOrInvalid: fold.counts.foreign + fold.counts.invalid }),
    ledgerTopicId,
    customers: Object.values(fold.customers).filter((c) => c.credits > 0).length,
    lastHeartbeatTs: fold.lastHeartbeat?.ts ?? null,
    petitionFiled: !!fold.petition,
    issues: fold.issues.slice(0, 10),
  };
}

export const premortemRoutes: FastifyPluginAsync = async (base) => {
  const app = base.withTypeProvider<ZodTypeProvider>();

  // Paid ($0.05, payTo AUDITOR). Public data, so anyone may buy a premortem of any agent.
  app.post('/premortem', { schema: { body: z.object({ accountId: AccountId, ledgerTopicId: AccountId.optional() }) } }, async (req, reply) => {
    const p = paidContext(req);
    if (!p) return fail(reply, 400, 'PAYMENT_UNREADABLE', 'Payment payload could not be decoded');
    // Before any mirror work: a replayed payment gets nothing, not even a 4xx that costs us calls.
    if (!seen.claim(p.key) || (await prisma.payment.findUnique({ where: { txId: p.key }, select: { id: true } }))) {
      return fail(reply, 409, 'PAYMENT_ALREADY_USED', 'This payment was already used');
    }
    const { accountId, ledgerTopicId } = req.body;

    let data;
    if (ledgerTopicId) {
      // An explicit topic keeps the strict ledger contract: no silent fallback.
      const l = await loadLedger(ledgerTopicId, accountId);
      if (!('fold' in l)) return fail(reply, 422, l.code, l.message);
      data = await ledgerPremortem(accountId, ledgerTopicId, l.fold);
    } else {
      if (accountNum(accountId) < 1000) return fail(reply, 422, 'SYSTEM_ACCOUNT', 'System accounts have no runway');
      const enrolled = await prisma.enrollment.findFirst({ where: { account: accountId }, orderBy: { createdAt: 'desc' }, select: { ledgerTopicId: true } });
      const l = enrolled ? await loadLedger(enrolled.ledgerTopicId, accountId) : null;
      if (enrolled && l && 'fold' in l) data = await ledgerPremortem(accountId, enrolled.ledgerTopicId, l.fold);
      else {
        const acct = await mirror<MirrorAccount>(`/api/v1/accounts/${accountId}?transactions=false`);
        if (!acct?.created_timestamp || acct.deleted) return fail(reply, 404, 'ACCOUNT_NOT_FOUND', 'Account not found on Hedera testnet');
        data = await onChainPremortem(acct);
      }
    }

    const id = `pm_${randomUUID()}`;
    await recordPayment('POST /premortem', p, 'PREMORTEM', id);
    req.log.info({ premortemId: id, accountId, risk: data.risk, basis: data.basis }, 'premortem served pending settlement');
    return ok(reply, { premortemId: id, accountId, ...data });
  });
};
