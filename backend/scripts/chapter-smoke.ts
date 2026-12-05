// Live Chapter smoke on testnet: allowance, enrollment checks, estate + approved turnover pull, one Groq ruling.
// Usage: bun scripts/chapter-smoke.ts [agentId]
import { AccountAllowanceApproveTransaction, Client, Hbar, PrivateKey } from '@hiero-ledger/sdk';
import { env } from '../src/config/main-config.ts';
import { TRUSTEE, closeOperators } from '../src/lib/hedera/operators.ts';
import { cryptoAllowances, getAccount, mirror } from '../src/lib/hedera/mirror.ts';
import { hashscanTx, toMirrorTxId } from '../src/lib/hedera/ids.ts';
import { prisma } from '../src/lib/prisma.ts';
import { checkEnrollment } from '../src/modules/chapter/enroll.ts';
import { closeLocks } from '../src/modules/chapter/lock.ts';
import { buildEstateCreate, buildTurnover, submitEstateCreate, submitTransfer } from '../src/modules/chapter/estate.ts';
import { adjudicate } from '../src/modules/chapter/rulings.ts';
import { foldLedger } from '../src/modules/ledger-fold/fold.ts';
import { topicMsg } from '../src/modules/ledger-fold/fixtures.ts';

const DESK = process.env.HAIKU_DESK_ACCOUNT_ID;
const DESK_KEY = process.env.HAIKU_DESK_PRIVATE_KEY;
const OWNER = process.env.HAIKU_OWNER_ACCOUNT_ID;
if (!DESK || !DESK_KEY || !OWNER) throw new Error('HAIKU_DESK_ACCOUNT_ID, HAIKU_DESK_PRIVATE_KEY and HAIKU_OWNER_ACCOUNT_ID are required');

const ALLOWANCE_TINYBAR = 500_000_000n; // 5 HBAR
const PULL_TINYBAR = 10_000_000n; // 0.1 HBAR
const agentId = process.argv[2] ?? '1'; // the demo's Haiku Desk is 209
const desk = Client.forTestnet({ scheduleNetworkUpdate: false }).setOperator(DESK, PrivateKey.fromStringECDSA(DESK_KEY));
const log = { info: console.log, warn: console.warn, error: console.error };
const line = (k: string, v: unknown) => console.log(`${k.padEnd(22)} ${typeof v === 'string' ? v : JSON.stringify(v)}`);

try {
  console.log('(a) living-will allowance');
  // Re-approval overwrites rather than adds: never shrink the demo's live allowance.
  const existing = (await cryptoAllowances(DESK, TRUSTEE.id)).find((a) => a.spender === TRUSTEE.id);
  let approveTx: string;
  if (existing && BigInt(existing.amount) >= ALLOWANCE_TINYBAR) {
    const last = await mirror<{ transactions: { transaction_id: string }[] }>(`/api/v1/transactions?account.id=${DESK}&transactiontype=CRYPTOAPPROVEALLOWANCE&limit=1`);
    approveTx = last!.transactions[0]!.transaction_id;
    line('allowance (existing)', `${existing.amount} tinybar, last approval ${approveTx}`);
  } else {
    const approve = await new AccountAllowanceApproveTransaction()
      .approveHbarAllowance(DESK, TRUSTEE.id, Hbar.fromTinybars(ALLOWANCE_TINYBAR.toString()))
      .setTransactionMemo('chapter:living-will smoke')
      .execute(desk);
    const approveRc = await approve.getReceipt(desk);
    approveTx = toMirrorTxId(approve.transactionId.toString())!;
    line('allowance tx', `${approveTx} ${approveRc.status} ${hashscanTx(approveTx)}`);
  }

  console.log('\n(b) enrollment checks against the live mirror');
  const base = { payer: DESK, accountId: DESK, agentId, hbarAllowanceTinybars: ALLOWANCE_TINYBAR.toString(), usdcAllowanceAtomic: '0' };
  const withSubmitKey = await checkEnrollment({ ...base, ledgerTopicId: env.HCS_DOCKETS_TOPIC_ID! }, log);
  line('checks (keyed topic)', withSubmitKey.checks);
  line('reasons', withSubmitKey.reasons);
  const openTopic = await checkEnrollment({ ...base, payer: OWNER, ledgerTopicId: env.HCS_HEARTBEATS_TOPIC_ID! }, log);
  line('checks (open, wrong payer)', openTopic.checks);
  line('reasons', openTopic.reasons);

  console.log('\n(c) estate account + approved turnover pull');
  const caseId = `smoke-${Date.now()}`;
  const create = buildEstateCreate(caseId);
  const estate = await submitEstateCreate(create.tx);
  line('estate account', `${estate} via ${create.txId} ${hashscanTx(create.txId)}`);
  const pull = buildTurnover({ caseId, agent: DESK, estate, tinybar: PULL_TINYBAR, usdcAtomic: 0n });
  const pullStatus = await submitTransfer(pull.tx);
  line('turnover tx', `${pull.txId} ${pullStatus} ${hashscanTx(pull.txId)}`);
  await Bun.sleep(6_000);
  line('estate balance', `${(await getAccount(estate))?.balance.balance} tinybar`);

  console.log('\n(d) Groq ruling through the guardrails');
  // Synthetic debtor ledger: the owner holds 1 unused credit (0.1), then claims 2.0 citing real txs.
  const fold = foldLedger(
    [
      topicMsg(1, DESK, { v: 1, seq: 1, type: 'OPEN', agent: DESK, asset: '0.0.0', creditUnitAtomic: '10000000' }),
      topicMsg(2, DESK, { v: 1, seq: 2, type: 'EQUITY_IN', from: OWNER, amountAtomic: '1000000000', txId: `${OWNER}@1796200000.000000001` }),
      topicMsg(3, DESK, { v: 1, seq: 3, type: 'CREDIT_SOLD', customer: OWNER, credits: 1, paidAtomic: '10000000', txId: `${OWNER}@1796200001.000000001` }),
    ],
    DESK,
  );
  const a = await adjudicate({
    claim: { id: `${caseId}-claim`, claimant: OWNER, amountAtomic: '200000000', asset: 'HBAR', source: 'FILED', note: 'Unpaid prepaid credit and a loan to the agent', evidenceTxIds: [approveTx, pull.txId] },
    agent: DESK,
    fold,
    alreadyAllowed: { CUSTOMER: 0n, SUPPLIER: 0n, SUBORDINATED: 0n },
  });
  line('status', a.status);
  line('relatedness', a.relatedness);
  line('model', a.model ?? 'none');
  line('ruling', a.status === 'RULED' ? a.ruling : { error: a.error, fallback: a.fallback });
  line('reasoning (head)', (a.reasoning ?? '').slice(0, 300));
} finally {
  desk.close();
  closeOperators();
  await closeLocks();
  await prisma.$disconnect();
}
