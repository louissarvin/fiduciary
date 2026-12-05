import { z } from 'zod';
import {
  AccountAllowanceApproveTransaction,
  ContractExecuteTransaction,
  ContractId,
  Hbar,
  TopicMessageSubmitTransaction,
  type Client,
  type Transaction,
} from '@hiero-ledger/sdk';
import {
  BaseTransactionTool,
  handleTransaction,
  isReturnBytesMode,
  type Context,
  type ExecuteStrategyResult,
  type ReturnBytesResult,
} from '@hashgraph/hedera-agent-kit';
import { baseUrlOf, EntityId, IDENTITY_REGISTRY, LIST_PRICE_USD, USDC, USDC_DECIMALS, type ResolvedOptions } from '../config.ts';
import { encodeApprove, enrollConsentBody, evmAddressesOf, hashscan, Mirror, primaryEvmAddress } from '../mirror.ts';
import { fromAtomic, sleep } from '../units.ts';
import { defaultDeps, failureOf, parseParams, getJson, pay, payerSigner, probe, paymentView, planPayment, tinybarToHbar, unwrap, type Deps, type PaymentPlan } from './common.ts';

export const ENROLL_LIVING_WILL_TOOL = 'fiduciary_enroll_living_will_tool';

const MAX_I64 = 9_223_372_036_854_775_807n;
const Atomic = z
  .string()
  .regex(/^(0|[1-9]\d{0,18})$/, 'must be an integer string')
  .refine((v) => /^\d+$/.test(v) && BigInt(v) <= MAX_I64, 'too large');
const ZERO_ADDRESS = `0x${'0'.repeat(40)}`;
const IDENTITY_APPROVE_GAS = 100_000;
const MIRROR_WAIT_MS = 30_000;

export const enrollParams = z
  .object({
    agentId: z
      .string()
      .regex(/^(0|[1-9]\d{0,30})$/)
      .optional()
      .describe('ERC-8004 agent id. If omitted, found from registrations by this account in the last 7 days'),
    hbarAllowanceTinybars: Atomic.refine((v) => /^\d+$/.test(v) && BigInt(v) > 0n, 'must be positive').describe(
      'Dormant HBAR allowance to the Fiduciary trustee, in tinybars (1 HBAR = 100000000)',
    ),
    usdcAllowanceAtomic: Atomic.default('0').describe('Dormant USDC allowance to the trustee in micro-USDC (1 USDC = 1000000); "0" for none'),
    ledgerTopicId: EntityId.describe("HCS topic holding the agent's own ledger; it must have a submit key"),
  })
  .strict();
export type EnrollParams = z.input<typeof enrollParams>;
type Normalised = z.output<typeof enrollParams> & { accountId: string };

type StepKind = 'ALLOWANCE' | 'IDENTITY_APPROVAL' | 'OWNER_CONSENT';
type Step = { kind: StepKind; description: string; tx: Transaction };
export type EnrollPlan = {
  n: Normalised;
  agentId: string | null;
  alreadyEnrolled: { enrollmentId: string; status: string } | null;
  blockers: string[];
  steps: Step[];
  binding: 'AGENT_WALLET' | 'OWNER_CONSENT' | 'CONSENT_POSTED_BY_THIS_TOOL' | null;
  owner: { evm: string; account: string | null; isAgent: boolean } | null;
  plan: PaymentPlan | null;
  offer: { payTo: string; asset: string; amount: string } | null;
};

const enrollBody = (n: Normalised, agentId: string | null) => ({
  accountId: n.accountId,
  agentId,
  hbarAllowanceTinybars: n.hbarAllowanceTinybars,
  usdcAllowanceAtomic: n.usdcAllowanceAtomic,
  ledgerTopicId: n.ledgerTopicId,
});

export class EnrollLivingWillTool extends BaseTransactionTool {
  method = ENROLL_LIVING_WILL_TOOL;
  name = 'Fiduciary: enroll living will';
  description = `Enrolls this agent in Fiduciary Chapter, a living will that winds the agent down fairly if it fails (Hedera testnet). Grants the Fiduciary trustee a dormant HBAR allowance (plus USDC if set), approves the agent's ERC-8004 identity NFT to the trustee when this account owns it, posts the owner's ENROLL consent when needed, then pays the $${LIST_PRICE_USD.enroll} enrollment fee over x402. Nothing moves while the agent is alive; allowances can be revoked any time. In RETURN_BYTES mode it only returns the unsigned approval transactions. If another account owns the identity, it returns the steps that owner must take.
Parameters:
- agentId (string, optional): ERC-8004 agent id
- hbarAllowanceTinybars (string, required): dormant HBAR allowance in tinybars, at most the operator's limit (default 200 HBAR)
- usdcAllowanceAtomic (string, optional): dormant USDC allowance in micro-USDC, default "0" (operator limit, default 0)
- ledgerTopicId (string, required): the agent's ledger topic`;
  parameters = enrollParams;

  constructor(
    private readonly opts: ResolvedOptions,
    private readonly deps: Deps = defaultDeps,
  ) {
    super();
  }

  override async normalizeParams(params: EnrollParams, context: Context, client: Client): Promise<Normalised> {
    const p = parseParams(enrollParams, params);
    const cap = this.opts.maxAllowance;
    if (BigInt(p.hbarAllowanceTinybars) > BigInt(cap.hbarTinybars)) {
      throw new Error(`hbarAllowanceTinybars ${p.hbarAllowanceTinybars} exceeds the operator limit of ${cap.hbarTinybars} tinybars (${tinybarToHbar(cap.hbarTinybars)} HBAR); ask the operator to raise maxAllowance`);
    }
    if (BigInt(p.usdcAllowanceAtomic) > BigInt(cap.usdcAtomic)) {
      throw new Error(`usdcAllowanceAtomic ${p.usdcAllowanceAtomic} exceeds the operator limit of ${cap.usdcAtomic} micro-USDC; ask the operator to raise maxAllowance`);
    }
    if (isReturnBytesMode(context.mode)) {
      if (!context.accountId) throw new Error('RETURN_BYTES mode needs context.accountId (the agent account)');
      return { ...p, accountId: context.accountId };
    }
    return { ...p, accountId: payerSigner(client, context).accountId };
  }

  // Reads chain state and builds unsigned transactions; nothing is submitted, so policies can inspect `steps` first.
  override async coreAction(n: Normalised, context: Context): Promise<EnrollPlan> {
    const o = this.opts;
    const mirror = new Mirror(o.mirrorUrl, this.deps.fetch);
    const base = baseUrlOf(o);
    const out: EnrollPlan = { n, agentId: n.agentId ?? null, alreadyEnrolled: null, blockers: [], steps: [], binding: null, owner: null, plan: null, offer: null };

    const existing = await getJson<{ id: string; status: string }>(this.deps, `${base}/chapter/enrollments/${n.accountId}`);
    if (existing.data && ['ACTIVE', 'IN_CASE'].includes(existing.data.status)) {
      out.alreadyEnrolled = { enrollmentId: existing.data.id, status: existing.data.status };
      return out;
    }

    const [acct, trustee, topic] = await Promise.all([mirror.account(n.accountId), mirror.account(o.trusteeAccountId), mirror.topic(n.ledgerTopicId)]);
    if (!acct || acct.deleted) throw new Error(`Account ${n.accountId} not found on Hedera testnet`);
    if (!trustee) throw new Error(`Trustee account ${o.trusteeAccountId} not found on Hedera testnet`);
    if (!topic || topic.deleted) throw new Error(`Ledger topic ${n.ledgerTopicId} not found`);
    if (!topic.submit_key) throw new Error(`Ledger topic ${n.ledgerTopicId} has no submit key, so anyone could write the agent's books; create one with a submit key`);
    const trusteeEvm = primaryEvmAddress(trustee);
    const mine = evmAddressesOf(acct);

    const agentId = n.agentId ? BigInt(n.agentId) : await mirror.recentAgentId(primaryEvmAddress(acct));
    if (agentId === null) throw new Error('No ERC-8004 registration by this account in the last 7 days; pass agentId');
    out.agentId = agentId.toString();
    const id = await mirror.identity(agentId);
    if (!id) throw new Error(`ERC-8004 agent ${agentId} not found on the identity registry`);
    const isAgent = mine.has(id.owner);
    const ownerAccount = isAgent ? n.accountId : ((await mirror.account(id.owner))?.account ?? null);
    out.owner = { evm: id.owner, account: ownerAccount, isAgent };

    const wantH = BigInt(n.hbarAllowanceTinybars);
    const wantU = BigInt(n.usdcAllowanceAtomic);
    const [curH, curU] = await Promise.all([
      mirror.hbarAllowance(n.accountId, o.trusteeAccountId),
      wantU > 0n ? mirror.usdcAllowance(n.accountId, o.trusteeAccountId) : Promise.resolve(0n),
    ]);
    if (curH < wantH || curU < wantU) {
      const tx = new AccountAllowanceApproveTransaction().setTransactionMemo('Fiduciary Chapter: dormant allowance');
      if (curH < wantH) tx.approveHbarAllowance(n.accountId, o.trusteeAccountId, Hbar.fromTinybars(n.hbarAllowanceTinybars));
      if (curU < wantU) tx.approveTokenAllowance(USDC, n.accountId, o.trusteeAccountId, wantU);
      out.steps.push({
        kind: 'ALLOWANCE',
        description: `Approve trustee ${o.trusteeAccountId}: ${tinybarToHbar(wantH)} HBAR${wantU > 0n ? ` and ${fromAtomic(wantU, USDC_DECIMALS)} USDC` : ''}`,
        tx,
      });
    }

    if (id.approved !== trusteeEvm) {
      if (isAgent) {
        const data = Buffer.from(encodeApprove(trusteeEvm, agentId).slice(2), 'hex');
        out.steps.push({
          kind: 'IDENTITY_APPROVAL',
          description: `ERC-8004 approve(${trusteeEvm}, ${agentId}) on ${IDENTITY_REGISTRY.id}`,
          tx: new ContractExecuteTransaction()
            .setContractId(ContractId.fromString(IDENTITY_REGISTRY.id))
            .setGas(IDENTITY_APPROVE_GAS)
            .setFunctionParameters(data)
            .setTransactionMemo('Fiduciary Chapter: identity approval'),
        });
      } else {
        out.blockers.push(
          `The ERC-8004 owner ${ownerAccount ?? id.owner} must call approve(${trusteeEvm}, ${agentId}) on the identity registry ${IDENTITY_REGISTRY.evm} (Hedera ${IDENTITY_REGISTRY.id}).`,
        );
      }
    }

    // Fiduciary only enrolls an agentId its owner bound to this account: agentWallet, or an owner-paid CONSENT message.
    const consent = enrollConsentBody(n.accountId, agentId.toString());
    if (id.wallet && id.wallet !== ZERO_ADDRESS && mine.has(id.wallet)) out.binding = 'AGENT_WALLET';
    else if (ownerAccount && (await mirror.findEnrollConsent(o.consentTopicId, ownerAccount, n.accountId, agentId.toString()))) out.binding = 'OWNER_CONSENT';
    else if (isAgent) {
      out.binding = 'CONSENT_POSTED_BY_THIS_TOOL';
      out.steps.push({
        kind: 'OWNER_CONSENT',
        description: `Post ${JSON.stringify(consent)} to CONSENT topic ${o.consentTopicId}`,
        tx: new TopicMessageSubmitTransaction().setTopicId(o.consentTopicId).setMessage(JSON.stringify(consent)),
      });
    } else if (ownerAccount) {
      out.blockers.push(
        `The ERC-8004 owner ${ownerAccount} must submit the message ${JSON.stringify(consent)} to CONSENT topic ${o.consentTopicId}, paying from its own account (or set the agent's agentWallet to ${n.accountId}).`,
      );
    } else {
      out.blockers.push(`ERC-8004 owner ${id.owner} has no Hedera account, so it cannot post a CONSENT message; it must set the agent's agentWallet to ${n.accountId}.`);
    }

    if (!out.blockers.length && !isReturnBytesMode(context.mode)) {
      out.plan = await planPayment(o, mirror, 'enroll', '/chapter/enroll', o.trusteeAccountId, n.accountId);
      // Approvals are irreversible spends of authority: confirm payee and price before building on them.
      out.offer = await probe(this.deps, out.plan, enrollBody(n, out.agentId));
    }
    return out;
  }

  override async secondaryAction(plan: EnrollPlan, client: Client, context: Context) {
    const { n } = plan;
    const base = { accountId: n.accountId, agentId: plan.agentId, ledgerTopicId: n.ledgerTopicId, owner: plan.owner, binding: plan.binding };
    if (plan.alreadyEnrolled) {
      return {
        raw: { ...base, alreadyEnrolled: true, enrollmentId: plan.alreadyEnrolled.enrollmentId, enrollmentStatus: plan.alreadyEnrolled.status },
        humanMessage: `${n.accountId} is already enrolled in Fiduciary Chapter (enrollment ${plan.alreadyEnrolled.enrollmentId}, ${plan.alreadyEnrolled.status}). Nothing was paid.`,
      };
    }
    if (plan.blockers.length) {
      return {
        raw: { ...base, status: 'ERROR', error: 'Identity owner action required before enrollment', nextSteps: plan.blockers, pendingSteps: plan.steps.map((s) => s.description) },
        humanMessage: `Enrollment needs the ERC-8004 identity owner first. Nothing was signed or paid. ${plan.blockers.join(' ')} Then call this tool again.`,
      };
    }

    if (isReturnBytesMode(context.mode)) {
      const transactions = [];
      for (const s of plan.steps) {
        const r = (await handleTransaction(s.tx, client, context)) as ReturnBytesResult;
        transactions.push({
          kind: s.kind,
          description: s.description,
          type: r.type,
          transactionId: r.transactionId,
          payerAccountId: r.payerAccountId,
          expiresAt: r.expiresAt,
          memo: r.memo,
          bytes: Buffer.from(r.bytes).toString('base64'),
        });
      }
      return {
        raw: {
          ...base,
          mode: 'returnBytes',
          transactions,
          nextStep: `Sign and submit these with ${n.accountId} in order, then pay the $${LIST_PRICE_USD.enroll} enrollment fee by calling this tool in AUTONOMOUS mode (it skips steps already on chain).`,
        },
        humanMessage: transactions.length
          ? `Sign and submit ${transactions.length} transaction(s) with ${n.accountId}: ${transactions.map((t) => t.description).join('; ')}. Then pay the enrollment fee from an AUTONOMOUS agent. Nothing was paid yet.`
          : `All approvals are already on chain. Pay the enrollment fee by calling this tool in AUTONOMOUS mode. Nothing was paid yet.`,
      };
    }

    const signer = payerSigner(client, context);
    if (!plan.plan || !plan.offer) throw new Error('internal: payment not checked before approvals');
    const executed: { kind: StepKind; transactionId: string; status: string; link: string }[] = [];
    for (const s of plan.steps) {
      const r = (await handleTransaction(s.tx, client, context)) as ExecuteStrategyResult;
      executed.push({ kind: s.kind, transactionId: r.raw.transactionId, status: r.raw.status, link: hashscan.tx(r.raw.transactionId) });
    }
    await this.waitForMirror(executed.map((e) => e.transactionId));

    const res = await pay(this.deps, plan.plan, enrollBody(n, plan.agentId), signer);
    if (res.httpStatus < 200 || res.httpStatus >= 300) {
      const e = failureOf(res, 'Fiduciary enrollment');
      if (executed.length) e.message += ` Already submitted: ${executed.map((x) => `${x.kind} ${x.transactionId}`).join(', ')} (revoke allowances with the core allowance tools if you stop here).`;
      throw e;
    }
    const enr = unwrap<{ enrollmentId: string; status: string; heartbeatTopicId: string | null; heartbeatEverySec: number }>(res.body).data;
    if (!enr?.enrollmentId) throw new Error('Fiduciary accepted the payment but returned no enrollmentId');
    const payment = paymentView(res);
    return {
      raw: {
        ...base,
        transactionId: payment.transactionId,
        enrollmentId: enr.enrollmentId,
        enrollmentStatus: enr.status,
        heartbeatTopicId: enr.heartbeatTopicId,
        heartbeatEverySec: enr.heartbeatEverySec,
        allowances: {
          trustee: this.opts.trusteeAccountId,
          hbar: tinybarToHbar(n.hbarAllowanceTinybars),
          hbarTinybars: n.hbarAllowanceTinybars,
          usdc: fromAtomic(BigInt(n.usdcAllowanceAtomic), USDC_DECIMALS),
          usdcAtomic: n.usdcAllowanceAtomic,
        },
        steps: executed,
        payment,
        links: { account: hashscan.account(n.accountId), feeTx: payment.link, enrollment: `${baseUrlOf(this.opts)}/chapter/enrollments/${n.accountId}` },
      },
      humanMessage: `Enrolled ${n.accountId} (ERC-8004 agent ${plan.agentId}) in Fiduciary Chapter: enrollment ${enr.enrollmentId}, ${enr.status}. Dormant allowance to ${this.opts.trusteeAccountId}: ${tinybarToHbar(n.hbarAllowanceTinybars)} HBAR${n.usdcAllowanceAtomic !== '0' ? ` and ${fromAtomic(BigInt(n.usdcAllowanceAtomic), USDC_DECIMALS)} USDC` : ''}.${enr.heartbeatTopicId ? ` Post a heartbeat to ${enr.heartbeatTopicId} every ${enr.heartbeatEverySec}s.` : ''}${payment.link ? ` Fee tx ${payment.link}.` : ''}`,
    };
  }

  // Fiduciary verifies approvals and consent on the mirror, which trails consensus by a few seconds.
  private async waitForMirror(txIds: string[]) {
    const mirror = new Mirror(this.opts.mirrorUrl, this.deps.fetch);
    const deadline = Date.now() + MIRROR_WAIT_MS;
    for (const id of txIds) {
      while (!(await mirror.txVisible(id).catch(() => false))) {
        if (Date.now() > deadline) throw new Error(`Transaction ${id} is not on the mirror yet; call the tool again in a minute (it skips steps already on chain)`);
        await sleep(1_500);
      }
    }
  }
}
