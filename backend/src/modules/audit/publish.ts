import { createHash } from 'node:crypto';
import type { Hex } from 'viem';
import { env } from '../../config/main-config.ts';
import { AUDITOR } from '../../lib/hedera/operators.ts';
import { HCS_MAX_BYTES, publish } from '../../lib/hedera/hcs.ts';
import { mirror, type MirrorTx } from '../../lib/hedera/mirror.ts';
import { toMirrorTxId } from '../../lib/hedera/ids.ts';
import { giveAuditFeedback } from '../../lib/evm/erc8004.ts';
import { hederaPublic } from '../../lib/evm/clients.ts';
import { bookEntry } from '../books/ledger.ts';
import type { Figures, OpinionKind } from './opinion.ts';
import type { AuditSource } from './constants.ts';
import { FEEDBACK_SHORT } from './feedback.ts';
import { trail } from '../../lib/hedera/auditTrail.ts';

/** JSON with sorted keys and bigints as strings, so equal content always hashes the same. */
export function canonical(v: unknown): string {
  if (typeof v === 'bigint') return JSON.stringify(v.toString());
  if (v === null || typeof v !== 'object') return JSON.stringify(v ?? null);
  if (Array.isArray(v)) return `[${v.map(canonical).join(',')}]`;
  const o = v as Record<string, unknown>;
  return `{${Object.keys(o)
    .filter((k) => o[k] !== undefined)
    .sort()
    .map((k) => `${JSON.stringify(k)}:${canonical(o[k])}`)
    .join(',')}}`;
}

export const sha256 = (s: string) => createHash('sha256').update(s).digest('hex');

export type OpinionMessage = {
  v: 1;
  auditId: string;
  account: string;
  source: AuditSource; // SELF: Fiduciary audited itself, nobody paid
  members?: string[]; // consolidated audit: every account audited as one entity
  opinion: OpinionKind;
  figures: Record<string, string | number>;
  findings: string[];
  hashes: { books: string; patterns: string; reconciliation: string; report: string };
  model: string | null;
  ts: string;
  ask?: { q: readonly string[]; post: string }; // validation prompt: free POST of {useful, wouldPay, note?}
};

/** Compact figure keys keep the OPINIONS message well under 1024 bytes; the full report is hash-linked. */
const compactFigures = (f: Figures) => ({
  rev: f.revenueUsdMicro,
  arm: f.armsLengthRevenueUsdMicro,
  rel: f.relatedRevenueUsdMicro,
  cost: f.costsUsdMicro,
  sales: f.sales,
  payers: f.payers,
  indep: f.independentPayers,
  margin: f.marginPct,
  armMargin: f.armsLengthMarginPct,
  wash: f.washScore,
  relPct: f.relatedSharePct,
});

const bytes = (m: OpinionMessage) => new TextEncoder().encode(JSON.stringify(m)).length;

/** Builds the OPINIONS message with its validation prompt, dropping finding codes until it fits one HCS chunk. */
export function opinionMessage(
  p: Omit<OpinionMessage, 'v' | 'figures' | 'findings' | 'ask'> & { figures: Figures; findings: string[]; feedbackUrl?: string },
): OpinionMessage {
  const { feedbackUrl, ...rest } = p;
  const msg: OpinionMessage = { v: 1, ...rest, figures: compactFigures(p.figures), findings: p.findings.slice(0, 6) };
  if (feedbackUrl) msg.ask = { q: FEEDBACK_SHORT, post: feedbackUrl };
  while (bytes(msg) > HCS_MAX_BYTES && msg.findings.length) msg.findings.pop();
  // An absurdly long PUBLIC_URL must not block publishing; the /audit page still carries the prompt.
  if (bytes(msg) > HCS_MAX_BYTES) delete msg.ask;
  return msg;
}

/** Charged fee of a submitted tx once the mirror has it; null if it does not show up in time. */
async function chargedFee(sdkTxId: string, tries = 8): Promise<{ id: string; fee: bigint } | null> {
  const id = toMirrorTxId(sdkTxId);
  if (!id) return null;
  for (let i = 0; i < tries; i++) {
    const r = await mirror<{ transactions: MirrorTx[] }>(`/api/v1/transactions/${id}`);
    const t = r?.transactions.find((x) => x.nonce === 0);
    if (t) return { id, fee: BigInt(t.charged_tx_fee) };
    await Bun.sleep(1_500);
  }
  return null;
}

export async function publishOpinion(msg: OpinionMessage): Promise<{ seq: number; txId: string }> {
  if (!env.HCS_OPINIONS_TOPIC_ID) throw new Error('HCS_OPINIONS_TOPIC_ID not set');
  const r = await publish(AUDITOR, env.HCS_OPINIONS_TOPIC_ID, msg);
  // AUDIT_TRAIL: record our own on-chain action; fire-and-forget, never blocks or fails this path.
  trail({ actor: 'AUDITOR', action: 'OPINION_PUBLISHED', ref: msg.auditId, txIds: [r.txId], chain: 'hedera' });
  return { seq: r.seq, txId: toMirrorTxId(r.txId) ?? r.txId };
}

/** Books the HCS fee of a published opinion as a cost; call after the seq is persisted. */
export async function bookPublishFee(txId: string, auditId: string) {
  const fee = await chargedFee(txId);
  if (fee) await bookEntry({ type: 'COST', category: 'NETWORK_FEE', amountAtomic: fee.fee.toString(), asset: 'HBAR', counterparty: '0.0.802', txId: fee.id, note: `OPINIONS ${auditId}` });
}

/** ERC-8004 feedback from AUDITOR. A revert (e.g. self-feedback) is returned, never thrown. */
export async function postFeedback(agentId: string, p: { value: number; endpoint: string; uri: string; hash: Hex }): Promise<{ tx: string | null; error: string | null }> {
  try {
    const tx = await giveAuditFeedback({ agentId: BigInt(agentId), ...p });
    return { tx, error: null };
  } catch (e) {
    const v = e as { shortMessage?: string; metaMessages?: string[]; message: string };
    const text = [v.shortMessage ?? v.message, ...(v.metaMessages ?? []).slice(0, 2)].join(' ').replace(/\s+/g, ' ');
    return { tx: null, error: text.slice(0, 240) };
  }
}

/** Books the gas of a feedback tx; Hedera's relay reports gas price in weibars (1 tinybar = 1e10 weibar). */
export async function bookFeedbackFee(tx: string, agentId: string) {
  const rc = await hederaPublic.getTransactionReceipt({ hash: tx as Hex });
  const tinybar = (rc.gasUsed * rc.effectiveGasPrice) / 10_000_000_000n;
  if (tinybar > 0n) await bookEntry({ type: 'COST', category: 'NETWORK_FEE', amountAtomic: tinybar.toString(), asset: 'HBAR', counterparty: 'erc8004', txId: tx, note: `giveFeedback agent ${agentId}` });
}
