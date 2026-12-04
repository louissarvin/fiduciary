import type { TopicMessage } from '../../lib/hedera/mirror.ts';

export const AGENT = '0.0.7000';
export const OWNER = '0.0.7001';
export const C1 = '0.0.7101';
export const C2 = '0.0.7102';
export const QUILL = '0.0.7201';
export const STRANGER = '0.0.7999';

const T0 = 1796290000;

/** Mirror-shaped topic message; `validStart` doubles as the submit tx id. */
export function topicMsg(seq: number, payer: string, body: unknown, chunk?: { number: number; total: number; part: string; validStart: string }): TopicMessage {
  const validStart = chunk?.validStart ?? `${T0 + seq}.000000001`;
  const text = chunk ? chunk.part : typeof body === 'string' ? body : JSON.stringify(body);
  return {
    consensus_timestamp: `${T0 + seq}.000000100`,
    message: Buffer.from(text, 'utf8').toString('base64'),
    payer_account_id: payer,
    sequence_number: seq,
    running_hash: '',
    chunk_info: {
      initial_transaction_id: { account_id: payer, transaction_valid_start: validStart, nonce: 0, scheduled: false },
      number: chunk?.number ?? 1,
      total: chunk?.total ?? 1,
    },
  };
}

/** The research/20 seven-entry Haiku Desk ledger plus one foreign message. */
export function haikuLedger(): TopicMessage[] {
  let n = 0;
  const e = (b: Record<string, unknown>, payer = AGENT) => topicMsg(++n, payer, { v: 1, seq: n, ts: '2026-12-05T03:10:00.000Z', ...b });
  return [
    e({ type: 'OPEN', agent: AGENT, owner: OWNER, asset: '0.0.429274', creditUnitAtomic: '100000' }),
    e({ type: 'EQUITY_IN', from: OWNER, amountAtomic: '5000000', txId: `${OWNER}@1796289000.000000001` }),
    e({ type: 'CREDIT_SOLD', customer: C1, credits: 10, paidAtomic: '1000000', txId: `${C1}@1796290001.000000001`, purchaseId: 'p1', customerCredits: 10, totalCredits: 10 }),
    e({ type: 'CREDIT_SOLD', customer: C2, credits: 10, paidAtomic: '1000000', txId: `${C2}@1796290002.000000001`, purchaseId: 'p2', customerCredits: 10, totalCredits: 20 }),
    e({ type: 'CREDIT_USED', customer: C1, credits: 1, purchaseId: 'p1', jobId: 'j1', recognizedAtomic: '100000', customerCredits: 9, totalCredits: 19 }),
    e({ type: 'PAYABLE', supplier: QUILL, invoiceId: 'inv-1', amountAtomic: '400000', dueTs: '2026-12-12T00:00:00Z', memo: 'kigo' }),
    e({ type: 'HEARTBEAT', usdcAtomic: '1500000', hbarTinybars: '900000000', prepaidLiabilityAtomic: '1900000', payablesAtomic: '400000', burnPerDayAtomic: '2000000', runwayHours: 0 }),
    e({ type: 'CREDIT_SOLD', customer: STRANGER, credits: 50, paidAtomic: '5000000', txId: `${STRANGER}@1796290009.000000001` }, STRANGER),
  ];
}
