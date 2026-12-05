import { z } from 'zod';
import type { Client } from '@hiero-ledger/sdk';
import { BaseTransactionTool, type Context } from '@hashgraph/hedera-agent-kit';
import { DEFAULT_MAX_PRICE_USD, EntityId, HBAR_DECIMALS, LIST_PRICE_USD, USDC_DECIMALS, type ResolvedOptions } from '../config.ts';
import { hashscan, Mirror } from '../mirror.ts';
import { fromAtomic } from '../units.ts';
import { defaultDeps, failureOf, parseParams, pay, payerSigner, paymentView, planPayment, unwrap, type Deps, type PaymentPlan } from './common.ts';

export const PREMORTEM_TOOL = 'fiduciary_premortem_tool';

export const premortemParams = z
  .object({
    accountId: EntityId.describe('Hedera account of the agent to check, e.g. 0.0.12345 (this agent or a counterparty)'),
    ledgerTopicId: EntityId.optional().describe("HCS topic with the agent's fiduciary.ledger/1 entries; omit to use its enrolled ledger or else on-chain flows"),
  })
  .strict();
export type PremortemParams = z.infer<typeof premortemParams>;

type Risk = 'LOW' | 'MEDIUM' | 'HIGH';
export type PremortemView = {
  premortemId: string;
  accountId: string;
  basis: 'LEDGER' | 'ON_CHAIN_ONLY';
  basisNote?: string;
  asset: 'USDC' | 'HBAR';
  runwayHours: number | null;
  prepaidLiability: string | null;
  payables: string | null;
  cash: string;
  freeCash: string | null;
  risk: Risk;
  trailing?: { windowHours: number; outflowUsdMicro: string; inflowUsdMicro: string; transactions: number; truncated: boolean };
  ledgerTopicId: string | null;
  customers: number | null;
  lastHeartbeatTs: string | null;
  petitionFiled: boolean | null;
  issues: string[];
};

const ATOMIC = /^-?\d{1,30}$/;
const dec = (atomic: string | null | undefined, decimals: number) => (atomic != null && ATOMIC.test(atomic) ? fromAtomic(BigInt(atomic), decimals) : null);

/** Amounts as decimal strings in the basis asset (on-chain cash is USD), plus atomic originals. */
export function shapePremortem(v: PremortemView, payment: ReturnType<typeof paymentView>) {
  const decimals = v.asset === 'HBAR' ? HBAR_DECIMALS : USDC_DECIMALS;
  const ledger = v.basis === 'LEDGER';
  const unit = ledger ? v.asset : 'USD';
  const amounts = {
    cash: dec(v.cash, decimals),
    freeCash: dec(v.freeCash, decimals),
    prepaidLiability: dec(v.prepaidLiability, decimals),
    payables: dec(v.payables, decimals),
  };
  const raw = {
    transactionId: payment.transactionId,
    premortemId: v.premortemId,
    accountId: v.accountId,
    basis: v.basis,
    basisNote: v.basisNote ?? null,
    unit,
    risk: v.risk,
    runwayHours: v.runwayHours,
    ...amounts,
    amountsAtomic: { cash: v.cash, freeCash: v.freeCash, prepaidLiability: v.prepaidLiability, payables: v.payables },
    trailing: v.trailing
      ? { ...v.trailing, outflowUsd: dec(v.trailing.outflowUsdMicro, USDC_DECIMALS), inflowUsd: dec(v.trailing.inflowUsdMicro, USDC_DECIMALS) }
      : null,
    ledgerTopicId: v.ledgerTopicId,
    customers: v.customers,
    lastHeartbeatTs: v.lastHeartbeatTs,
    petitionFiled: v.petitionFiled,
    issues: v.issues ?? [],
    payment,
    links: { account: hashscan.account(v.accountId), ledger: v.ledgerTopicId ? hashscan.topic(v.ledgerTopicId) : null, feeTx: payment.link },
  };
  const runway = v.runwayHours != null ? `runway ${v.runwayHours} h` : ledger ? 'runway unknown (no heartbeat or burn rate)' : 'runway unknown (no outflows in the window)';
  const body = ledger
    ? ` Cash ${amounts.cash ?? '?'} ${unit}, free cash ${amounts.freeCash ?? '?'}, prepaid liability ${amounts.prepaidLiability ?? '?'}, payables ${amounts.payables ?? '?'}${v.petitionFiled ? '; a petition is on its ledger' : ''}.`
    : ` Cash $${amounts.cash ?? '?'}; runway is cash over ${raw.trailing ? `${raw.trailing.windowHours} h of` : ''} on-chain outflows. Prepaid liability and payables are unknown (no ledger).`;
  const issues = raw.issues.length ? ` Issues: ${raw.issues.slice(0, 3).join('; ')}.` : '';
  const fee = payment.amount ? ` Fee ${payment.amount} ${payment.asset}${payment.link ? `, tx ${payment.link}` : ''}.` : '';
  return { raw, humanMessage: `Premortem of ${v.accountId} (${v.basis}): risk ${v.risk}, ${runway}.${body.replace(/\s+/g, ' ')}${issues}${fee}` };
}

export class PremortemTool extends BaseTransactionTool {
  method = PREMORTEM_TOOL;
  name = 'Fiduciary: premortem';
  description = `Buys a solvency premortem of a Hedera agent account from Fiduciary (Hedera testnet), paid over x402 from this agent's account ($${LIST_PRICE_USD.premortem}, capped at $${DEFAULT_MAX_PRICE_USD.premortem} by default). Returns runway in hours, cash, prepaid liability (credits customers paid for but not yet used), payables and a LOW, MEDIUM or HIGH risk rating.
Call it before taking on prepaid obligations (selling credits, accepting prepayment), before prepaying or extending credit to another agent, or when this agent's runway is uncertain. Basis is LEDGER when the agent keeps a fiduciary.ledger/1 HCS topic, else ON_CHAIN_ONLY (runway from trailing on-chain outflows; liabilities unknown).
Parameters:
- accountId (string, required): account to check, e.g. 0.0.12345
- ledgerTopicId (string, optional): HCS ledger topic; if given it must be a valid ledger for this account`;
  parameters = premortemParams;

  constructor(
    private readonly opts: ResolvedOptions,
    private readonly deps: Deps = defaultDeps,
  ) {
    super();
  }

  override async normalizeParams(params: PremortemParams, context: Context, client: Client): Promise<PremortemParams> {
    const p = parseParams(premortemParams, params);
    payerSigner(client, context);
    return p;
  }

  // Plans the payment only, so policies at postCoreActionHook can block it before anything is signed.
  override async coreAction(p: PremortemParams, context: Context, client: Client): Promise<{ plan: PaymentPlan; body: PremortemParams }> {
    const signer = payerSigner(client, context);
    const plan = await planPayment(this.opts, new Mirror(this.opts.mirrorUrl, this.deps.fetch), 'premortem', '/premortem', this.opts.auditorAccountId, signer.accountId);
    return { plan, body: p };
  }

  override async secondaryAction(core: { plan: PaymentPlan; body: PremortemParams }, client: Client, context: Context) {
    const res = await pay(this.deps, core.plan, core.body, payerSigner(client, context));
    if (res.httpStatus === 409 && unwrap(res.body).error?.code === 'PAYMENT_ALREADY_USED') {
      throw new Error(`Fiduciary premortem: 409 PAYMENT_ALREADY_USED, this signed payment ${res.payment?.txId ?? ''} was already presented. It was not charged again; calling the tool again signs a fresh payment.`.replace(/\s+/g, ' '));
    }
    if (res.httpStatus !== 200) throw failureOf(res, 'Fiduciary premortem');
    const view = unwrap<PremortemView>(res.body).data;
    if (!view?.premortemId || (view.basis !== 'LEDGER' && view.basis !== 'ON_CHAIN_ONLY')) throw new Error('Fiduciary accepted the payment but returned no premortem');
    return shapePremortem(view, paymentView(res));
  }
}
