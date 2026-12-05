/**
 * Idempotent demo setup. Each step is skipped when demo-state.json says it is done.
 * Usage: bun scripts/setup-demo.ts [1,2,3,4,5,6]   (default: all)
 * Steps 3 to 5 need the Haiku Desk server running (bun start).
 */
import { AccountAllowanceApproveTransaction, AccountCreateTransaction, AccountUpdateTransaction, Client, Hbar, type PrivateKey } from '@hiero-ledger/sdk';
import { env, PRICE_CENTS } from '../src/config.ts';
import { tinybarForCents } from '../src/books.ts';
import { hbarBuyer } from '../src/buyer.ts';
import { signCredit } from '../src/credit-auth.ts';
import { setEnvVar } from '../src/envfile.ts';
import { approveIdentity, getApproved, ownerOf, registerAgent } from '../src/evm.ts';
import { exchangeRate, getAccount, hashscanTx, makeOperator, mirror, publish, transferHbar } from '../src/hedera.ts';
import { enrollConsent } from '../src/consent.ts';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { admin, DESK_URL, deskUp, ensureKey, loadState, OUT, saveState, say } from './lib.ts';

const desk = makeOperator(env.HAIKU_DESK_ACCOUNT_ID, env.HAIKU_DESK_PRIVATE_KEY);
const owner = makeOperator(env.HAIKU_OWNER_ACCOUNT_ID, env.HAIKU_OWNER_PRIVATE_KEY);
const state = loadState();
const save = () => saveState(state);
const tb = (hbar: number) => BigInt(Math.round(hbar * 1e8));

// Customers and Quill must not trace back to the owner or the desk, or the audit reads them as related parties.
const NEUTRAL: readonly { name: string; hbar: number }[] = [
  { name: 'CUSTOMER_1', hbar: 40 },
  { name: 'CUSTOMER_2', hbar: 40 },
  { name: 'QUILL', hbar: 20 },
  // More faucet-funded buyers for a desk that needs a wider arm's-length customer base, e.g. EXTRA_BUYERS=BUYER_1,BUYER_2,BUYER_3
  ...(process.env.EXTRA_BUYERS ?? '').split(',').filter((n) => /^[A-Z][A-Z0-9_]*$/.test(n)).map((name) => ({ name, hbar: 30 })),
];
const FAKE = { name: 'FAKE_CLAIMANT', hbar: 20 } as const;
const ALLOWANCE_HBAR = 200;
const EQUITY_HBAR = 50;
const CREDIT_USES: Record<string, number> = { CUSTOMER_1: 2, CUSTOMER_2: 3 };
// Customers that also buy one pay-per-call haiku in step 4; narrow it when a customer is low on HBAR.
const haikuBuyers = (process.env.HAIKU_BUYERS ?? 'CUSTOMER_1,CUSTOMER_2').split(',');
const INVOICES = [
  { invoiceId: 'quill-inv-1', hbar: 5, memo: 'Quill kigo season-word lookups, week 1 (net 7)', pay: true },
  { invoiceId: 'quill-inv-2', hbar: 12, memo: 'Quill kigo season-word lookups, week 2 (net 7)', pay: false },
];

async function step1Identity() {
  if (state.agentId === undefined) {
    const agentURI = `data:application/json;base64,${Buffer.from(
      JSON.stringify({
        type: 'https://eips.ethereum.org/EIPS/eip-8004#registration-v1',
        name: 'Haiku Desk',
        description: 'Writes a haiku to order for $0.05, or 10 prepaid credits for $1, paid over x402 on Hedera testnet. Demo agent run by the Fiduciary team (disclosed).',
        services: [
          { name: 'web', endpoint: `${env.PUBLIC_URL ?? `http://localhost:${env.PORT}`}/haiku` },
          { name: 'hedera', endpoint: `hedera:testnet:${desk.id}` },
        ],
        x402Support: true,
        active: true,
        registrations: [],
        supportedTrust: ['reputation'],
      }),
    ).toString('base64')}`;
    const r = await registerAgent(agentURI);
    state.agentId = r.agentId.toString();
    state.registerTx = r.hash;
    save();
    say('registered ERC-8004 identity', { agentId: state.agentId, tx: r.hash });
  }
  const agentId = BigInt(state.agentId as string);
  const nftOwner = (await ownerOf(agentId)).toLowerCase();
  if (nftOwner !== owner.evm) throw new Error(`agent ${agentId} is owned by ${nftOwner}, not HAIKU_OWNER ${owner.evm}`);
  if ((await getApproved(agentId)).toLowerCase() !== env.TRUSTEE_EVM) {
    state.identityApproveTx = await approveIdentity(env.TRUSTEE_EVM, agentId);
    save();
  }
  say('identity approved to TRUSTEE', { agentId: state.agentId, approveTx: state.identityApproveTx, trustee: env.TRUSTEE_EVM });
}

async function accountFor(name: string) {
  const id = process.env[`${name}_ACCOUNT_ID`];
  if (id) return id;
  const key = ensureKey(name);
  const found = await getAccount(`0x${key.publicKey.toEvmAddress()}`);
  if (found?.key) {
    setEnvVar(`${name}_ACCOUNT_ID`, found.account);
    return found.account;
  }
  return null;
}

async function createFundedByOwner(name: string, hbar: number) {
  const key = ensureKey(name);
  const tx = new AccountCreateTransaction()
    .setECDSAKeyWithAlias(key.publicKey)
    .setInitialBalance(Hbar.fromTinybars(tb(hbar).toString()))
    .setMaxAutomaticTokenAssociations(-1)
    .setAccountMemo(`fiduciary demo ${name.toLowerCase()}`)
    .freezeWith(owner.client);
  await tx.sign(key); // alias key must sign
  const resp = await tx.execute(owner.client);
  const rc = await resp.getReceipt(owner.client);
  const id = rc.accountId!.toString();
  setEnvVar(`${name}_ACCOUNT_ID`, id);
  return { accountId: id, fundTx: resp.transactionId.toString() };
}

/** Hedera faucet funding auto-creates a hollow account; its first self-paid, self-signed tx completes it. */
async function completeHollow(name: string, accountId: string, key: PrivateKey) {
  const client = Client.forTestnet({ scheduleNetworkUpdate: false }).setOperator(accountId, key);
  try {
    const resp = await new AccountUpdateTransaction().setAccountId(accountId).setAccountMemo(`fiduciary demo ${name.toLowerCase()}`).execute(client);
    await resp.getReceipt(client);
    return resp.transactionId.toString();
  } finally {
    client.close();
  }
}

async function faucetFund(evm: string, hbar: number) {
  const pat = process.env.PORTAL_PAT;
  if (!pat) return null;
  const res = await fetch('https://portal.hedera.com/api/disbursement/cli', {
    method: 'POST',
    headers: { authorization: `Bearer ${pat}`, 'content-type': 'application/json' },
    body: JSON.stringify({ address: evm, amount: hbar, network: 'testnet' }),
  });
  const body = (await res.json().catch(() => ({}))) as { transactionId?: string; error?: string; message?: string };
  if (!res.ok) throw new Error(`faucet ${res.status} ${body.error ?? body.message ?? ''}`);
  return body.transactionId ?? null;
}

class Paused extends Error {}

type MirrorTxRow = { transaction_id: string; name: string; result: string; transfers: { account: string; amount: number }[] };
// Fee collectors and node accounts (0.0.3 to 0.0.99) are never the economic sender; 0.0.2 (treasury/faucet) can be.
const isFeeAccount = (a: string) => {
  const n = Number(a.split('.')[2]);
  return ['0.0.98', '0.0.800', '0.0.801', '0.0.802'].includes(a) || (n >= 3 && n < 100);
};

/** Who created and funded an auto-created account: the creation tx payer and the largest debit in it. */
async function fundingOrigin(accountId: string) {
  const acct = await mirror<{ created_timestamp: string }>(`/api/v1/accounts/${accountId}?transactions=false`);
  if (!acct) throw new Error(`${accountId} not on mirror`);
  // The timestamp hit is the child CRYPTOCREATEACCOUNT; the funding transfer shares its tx id.
  const child = (await mirror<{ transactions: MirrorTxRow[] }>(`/api/v1/transactions?timestamp=${acct.created_timestamp}`))?.transactions[0];
  if (!child) return { createdTimestamp: acct.created_timestamp, creationTx: null, payer: null, sender: null };
  const all = (await mirror<{ transactions: MirrorTxRow[] }>(`/api/v1/transactions/${child.transaction_id}`))?.transactions ?? [child];
  const tx = all.find((t) => t.transfers.some((x) => x.account === accountId && x.amount > 0)) ?? child;
  const sender = tx.transfers.filter((x) => x.amount < 0 && !isFeeAccount(x.account)).sort((a, b) => a.amount - b.amount)[0]?.account ?? null;
  return { createdTimestamp: acct.created_timestamp, creationTx: tx.transaction_id, payer: tx.transaction_id.split('-')[0]!, sender };
}

async function step2Accounts() {
  state.accounts ??= {};
  const accounts = state.accounts;
  const mode = process.env.FUND_MODE ?? 'faucet';

  if (!accounts[FAKE.name]) {
    const r = await createFundedByOwner(FAKE.name, FAKE.hbar);
    accounts[FAKE.name] = { accountId: r.accountId, evm: `0x${ensureKey(FAKE.name).publicKey.toEvmAddress()}`, fundedBy: owner.id, fundTx: r.fundTx };
    save();
    say('FAKE_CLAIMANT created, funded by HAIKU_OWNER on purpose', accounts[FAKE.name]);
  }

  const unfunded: { name: string; evm: string; hbar: number }[] = [];
  for (const a of NEUTRAL) {
    if (accounts[a.name]) continue;
    const key = ensureKey(a.name);
    const evm = `0x${key.publicKey.toEvmAddress()}`;
    if (mode === 'owner') {
      say(`WARNING: ${a.name} funded by HAIKU_OWNER; the audit will treat it as a related party`);
      const r = await createFundedByOwner(a.name, a.hbar);
      accounts[a.name] = { accountId: r.accountId, evm, fundedBy: owner.id, fundTx: r.fundTx };
      save();
      continue;
    }
    let acct = await getAccount(evm);
    if (!acct && (await faucetFund(evm, a.hbar))) {
      for (let i = 0; !acct && i < 12; i++) {
        await Bun.sleep(5_000);
        acct = await getAccount(evm);
      }
    }
    if (!acct) {
      unfunded.push({ name: a.name, evm, hbar: a.hbar });
      continue;
    }
    const completeTx = acct.key ? undefined : await completeHollow(a.name, acct.account, key);
    setEnvVar(`${a.name}_ACCOUNT_ID`, acct.account);
    accounts[a.name] = { accountId: acct.account, evm, fundedBy: 'hedera-faucet', ...(completeTx ? { fundTx: completeTx } : {}) };
    save();
  }

  // Record who funded each faucet account so the audit can treat that account as a neutral root.
  for (const a of NEUTRAL) {
    const row = accounts[a.name] as (Record<string, unknown> & { accountId: string; fundedBy: string }) | undefined;
    if (row && row.fundedBy === 'hedera-faucet' && !row.origin) {
      row.origin = await fundingOrigin(row.accountId);
      save();
    }
  }

  if (unfunded.length) {
    writeFileSync(join(OUT, 'faucet-addresses.json'), `${JSON.stringify(unfunded.map(({ name, evm }) => ({ name, evm })), null, 2)}\n`);
    for (const u of unfunded) say(`${u.name}: fund ${u.evm} at https://portal.hedera.com/faucet`);
    throw new Paused(`PAUSED: ${unfunded.length} account(s) await faucet funding (out/faucet-addresses.json). Re-run "bun scripts/setup-demo.ts 2" after funding.`);
  }
  say('accounts', accounts);
}

async function step3AllowanceAndEquity() {
  if (!state.allowanceTx) {
    const resp = await new AccountAllowanceApproveTransaction()
      .approveHbarAllowance(desk.id, env.TRUSTEE_ACCOUNT_ID, Hbar.fromTinybars(tb(ALLOWANCE_HBAR).toString()))
      .setTransactionMemo('chapter:living-will v1')
      .execute(desk.client);
    await resp.getReceipt(desk.client);
    state.allowanceTx = resp.transactionId.toString();
    state.hbarAllowanceTinybars = tb(ALLOWANCE_HBAR).toString();
    save();
  }
  const allow = await mirror<{ allowances: { amount_granted: number }[] }>(
    `/api/v1/accounts/${desk.id}/allowances/crypto?spender.id=${env.TRUSTEE_ACCOUNT_ID}`,
  );
  say('HBAR allowance to TRUSTEE', { tx: state.allowanceTx, mirrorAmountGranted: allow?.allowances[0]?.amount_granted ?? 'not yet on mirror' });

  if (!state.equityTx) {
    await requireDesk();
    const txId = await transferHbar(owner, desk.id, tb(EQUITY_HBAR), 'haiku-desk owner equity');
    state.equityTx = txId;
    save();
    const r = await admin('/admin/equity', { txId });
    say('EQUITY_IN booked', { txId, ...r });
  }
}

async function requireDesk() {
  if (!(await deskUp())) throw new Error(`Haiku Desk is not running at ${DESK_URL}; start it with: bun start`);
}

function customerKey(name: string) {
  const id = process.env[`${name}_ACCOUNT_ID`];
  if (!id) throw new Error(`${name} has no account yet; run step 2`);
  return { id, key: ensureKey(name) };
}

async function step4Customers() {
  await requireDesk();
  const rate = await exchangeRate();
  // Cap computed here, not taken from the seller: 10% over list price.
  const packCap = tinybarForCents(PRICE_CENTS.credit * 10n * 11n / 10n, rate);
  const haikuCap = tinybarForCents(PRICE_CENTS.haiku * 2n, rate);
  const purchases = ((state.purchases as Record<string, unknown>) ??= {}) as Record<string, { txId: string; purchaseId: string }>;
  const uses = ((state.creditUses as Record<string, number>) ??= {});
  const sales = ((state.sales as Record<string, unknown>) ??= {}) as Record<string, { txId: string; haiku: string }>;

  for (const name of ['CUSTOMER_1', 'CUSTOMER_2']) {
    const c = customerKey(name);
    if (!purchases[name]) {
      const post = hbarBuyer(c.id, c.key, { payTo: desk.id, maxTinybar: packCap });
      const r = await post(`${DESK_URL}/credits`, {});
      if (r.status !== 200 || !r.settlement?.success) throw new Error(`${name} credit purchase failed: ${r.status} ${JSON.stringify(r.body)}`);
      purchases[name] = { txId: r.settlement.transaction, purchaseId: (r.body as { purchaseId: string }).purchaseId };
      save();
      say(`${name} bought 10 credits`, { settlementTx: r.settlement.transaction, hashscan: hashscanTx(r.settlement.transaction) });
    }
    for (let i = 0; i < 10 && (await credits(c.id)) === 0; i++) await Bun.sleep(1_000);

    while ((uses[name] ?? 0) < (CREDIT_USES[name] ?? 0)) {
      const topic = ['first frost on the ledger', 'a quiet server room', 'rain on a paper invoice'][uses[name] ?? 0] ?? 'autumn';
      const res = await fetch(`${DESK_URL}/haiku/credit`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(signCredit(c.key, c.id, topic)),
      });
      const body = (await res.json()) as { haiku?: string; creditsLeft?: number; error?: string };
      if (!res.ok) throw new Error(`${name} credit use failed: ${res.status} ${body.error}`);
      uses[name] = (uses[name] ?? 0) + 1;
      save();
      say(`${name} used a credit (${body.creditsLeft} left)`, { haiku: body.haiku });
    }

    if (!sales[name] && haikuBuyers.includes(name)) {
      const post = hbarBuyer(c.id, c.key, { payTo: desk.id, maxTinybar: haikuCap });
      const r = await post(`${DESK_URL}/haiku`, { topic: name === 'CUSTOMER_1' ? 'paying in HBAR' : 'a debt left unpaid' });
      if (r.status !== 200 || !r.settlement?.success) throw new Error(`${name} haiku purchase failed: ${r.status} ${JSON.stringify(r.body)}`);
      sales[name] = { txId: r.settlement.transaction, haiku: (r.body as { haiku: string }).haiku };
      save();
      say(`${name} bought one haiku`, { settlementTx: r.settlement.transaction });
    }
  }
}

const credits = async (id: string) => ((await (await fetch(`${DESK_URL}/credits/${id}`)).json()) as { credits: number }).credits;

async function step5Quill() {
  await requireDesk();
  const quill = process.env.QUILL_ACCOUNT_ID;
  if (!quill) throw new Error('QUILL has no account yet; run step 2');
  const inv = ((state.invoices as Record<string, unknown>) ??= {}) as Record<string, { bookedTx?: string; paidTx?: string }>;
  for (const i of INVOICES) {
    inv[i.invoiceId] ??= {};
    const row = inv[i.invoiceId]!;
    if (!row.bookedTx) {
      const r = await admin<{ hcsTxId: string }>('/admin/payable', { supplier: quill, invoiceId: i.invoiceId, amountTinybars: tb(i.hbar).toString(), memo: i.memo });
      row.bookedTx = r.hcsTxId;
      save();
      say(`PAYABLE ${i.invoiceId} ${i.hbar} HBAR`, { hcsTx: r.hcsTxId });
    }
    if (i.pay && !row.paidTx) {
      const r = await admin<{ txId: string }>('/admin/pay-payable', { supplier: quill, invoiceId: i.invoiceId });
      row.paidTx = r.txId;
      save();
      say(`PAYABLE_PAID ${i.invoiceId}`, { txId: r.txId });
    }
  }
}

async function step6Enroll() {
  if (state.enrollment) return say('already enrolled', state.enrollment);
  let up = false;
  try {
    up = (await fetch(`${env.FIDUCIARY_URL}/health`, { signal: AbortSignal.timeout(3_000) })).status < 500;
  } catch {
    up = false;
  }
  if (!up) return say(`SKIP step 6: Fiduciary is not reachable at ${env.FIDUCIARY_URL}. Re-run "bun scripts/setup-demo.ts 6" once the backend is up.`);
  if (state.agentId === undefined || !state.allowanceTx) throw new Error('run steps 1 and 3 first');
  // Fiduciary only enrolls an agentId its owner has bound to this account.
  if (!state.enrollConsent) {
    const r = await publish(owner, env.CONSENT_TOPIC_ID, JSON.stringify(enrollConsent(desk.id, state.agentId as string)));
    state.enrollConsent = r;
    save();
    say('owner ENROLL consent posted', { topic: env.CONSENT_TOPIC_ID, ...r, hashscan: hashscanTx(r.txId) });
  }
  const { seq } = state.enrollConsent as { seq: number };
  for (let i = 0; i < 10 && !(await mirror(`/api/v1/topics/${env.CONSENT_TOPIC_ID}/messages/${seq}`)); i++) await Bun.sleep(2_000);
  const rate = await exchangeRate();
  const post = hbarBuyer(desk.id, desk.key, { payTo: env.TRUSTEE_ACCOUNT_ID, maxTinybar: tinybarForCents(30n, rate) });
  const r = await post(`${env.FIDUCIARY_URL}/chapter/enroll`, {
    accountId: desk.id,
    agentId: state.agentId,
    hbarAllowanceTinybars: state.hbarAllowanceTinybars,
    usdcAllowanceAtomic: '0',
    ledgerTopicId: process.env.HAIKU_LEDGER_TOPIC_ID,
  });
  if (r.status !== 200 && r.status !== 201) throw new Error(`enroll failed ${r.status} ${JSON.stringify(r.body)}`);
  if (!r.settlement?.success) throw new Error(`enroll response without settlement ${JSON.stringify(r.body)}`);
  state.enrollment = { ...(r.body as object), settlementTx: r.settlement.transaction };
  save();
  say('enrolled in Chapter', state.enrollment);
  if (await deskUp()) {
    const c = await admin('/admin/cost', { vendor: env.TRUSTEE_ACCOUNT_ID, txId: r.settlement.transaction, memo: 'Fiduciary Chapter enrollment fee' });
    say('COST booked', c);
  } else say('Haiku Desk is down: book the enrollment COST later via POST /admin/cost');
}

const steps: Record<number, () => Promise<unknown>> = { 1: step1Identity, 2: step2Accounts, 3: step3AllowanceAndEquity, 4: step4Customers, 5: step5Quill, 6: step6Enroll };
const wanted = (process.argv[2] ?? '1,2,3,4,5,6').split(',').map(Number);

let failed = false;
try {
  for (const n of wanted) {
    const fn = steps[n];
    if (!fn) throw new Error(`unknown step ${n}`);
    say(`== step ${n}`);
    await fn();
  }
} catch (e) {
  if (e instanceof Paused) say(e.message);
  else {
    failed = true;
    console.error(`setup failed: ${(e as Error).message}`);
  }
} finally {
  desk.client.close();
  owner.client.close();
  say('state', { ...state, ledgerTopicId: process.env.HAIKU_LEDGER_TOPIC_ID });
}
process.exit(failed ? 1 : 0);
