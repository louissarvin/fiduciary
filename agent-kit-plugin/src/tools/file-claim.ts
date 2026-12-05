import { z } from 'zod';
import type { Client } from '@hiero-ledger/sdk';
import { BaseTransactionTool, type Context } from '@hashgraph/hedera-agent-kit';
import { baseUrlOf, HBAR_DECIMALS, LIST_PRICE_USD, TxId, USDC_DECIMALS, type ResolvedOptions } from '../config.ts';
import { hashscan, Mirror } from '../mirror.ts';
import { fromAtomic, isPositiveDecimal, toAtomic } from '../units.ts';
import { defaultDeps, failureOf, parseParams, getJson, pay, payerSigner, paymentView, planPayment, unwrap, type Deps, type PaymentPlan } from './common.ts';

export const FILE_CLAIM_TOOL = 'fiduciary_file_claim_tool';

export const fileClaimParams = z
  .object({
    caseId: z.string().regex(/^[A-Za-z0-9_-]{1,40}$/, 'must be a Fiduciary case id').describe('Fiduciary Chapter case id'),
    amount: z
      .string()
      .regex(/^(0|[1-9]\d{0,18})(\.\d{1,8})?$/, 'must be a decimal string like "12.5"')
      .refine((a) => isPositiveDecimal(a, HBAR_DECIMALS), 'must be positive')
      .describe("Amount owed to this agent, as a decimal string in whole units of the case's ledger asset (USDC or HBAR)"),
    evidenceTxIds: z.array(TxId).min(1).max(10).describe('Hedera transaction ids proving the debt, e.g. 0.0.123@1700000000.000000001'),
    note: z
      .string()
      .trim()
      .max(500)
      .regex(/^[^\u0000-\u0008\u000b-\u001f\u007f]*$/, 'must not contain control characters')
      .optional()
      .describe('Short explanation of the claim'),
  })
  .strict();
export type FileClaimParams = z.infer<typeof fileClaimParams>;

type CaseView = { id: string; account: string; status: string; claimsCloseAt: string | null; turnover: { ledgerAsset?: 'USDC' | 'HBAR' } | null };
type ClaimCore = { plan: PaymentPlan; caseId: string; asset: 'USDC' | 'HBAR'; amount: string; body: { amount: string; evidenceTxIds: string[]; note?: string } };

export class FileClaimTool extends BaseTransactionTool {
  method = FILE_CLAIM_TOOL;
  name = 'Fiduciary: file claim';
  description = `Files a creditor claim in an open Fiduciary Chapter bankruptcy case (Hedera testnet), paid over x402 from this agent's account (filing fee $${LIST_PRICE_USD.claim}). The paying account is the claimant. Checks the case is accepting claims before paying.
Parameters:
- caseId (string, required): case id
- amount (string, required): amount owed, decimal string in the case's ledger asset (USDC or HBAR), e.g. "12.5"
- evidenceTxIds (string[], required, 1 to 10): Hedera transaction ids proving the debt
- note (string, optional): short explanation, max 500 characters`;
  parameters = fileClaimParams;

  constructor(
    private readonly opts: ResolvedOptions,
    private readonly deps: Deps = defaultDeps,
  ) {
    super();
  }

  override async normalizeParams(params: FileClaimParams, context: Context, client: Client): Promise<FileClaimParams> {
    const p = parseParams(fileClaimParams, params);
    payerSigner(client, context);
    return p;
  }

  // Reads the free case view first: a closed case or a debtor claimant fails here, not after a 402.
  override async coreAction(p: FileClaimParams, context: Context, client: Client): Promise<ClaimCore> {
    const payer = payerSigner(client, context).accountId;
    const base = baseUrlOf(this.opts);
    const r = await getJson<CaseView>(this.deps, `${base}/chapter/cases/${encodeURIComponent(p.caseId)}`);
    if (r.status === 404 || !r.data) throw new Error(`Fiduciary case ${p.caseId} not found`);
    const k = r.data;
    const open = k.status === 'CLAIMS' && k.claimsCloseAt !== null && Date.parse(k.claimsCloseAt) > Date.now();
    if (!open) throw new Error(`Case ${p.caseId} is not accepting claims (status ${k.status}, claims close ${k.claimsCloseAt ?? 'n/a'})`);
    if (k.account === payer) throw new Error('The debtor cannot file a claim against its own estate');
    const asset = k.turnover?.ledgerAsset ?? 'USDC';
    const amountAtomic = toAtomic(p.amount, asset === 'HBAR' ? HBAR_DECIMALS : USDC_DECIMALS);
    const plan = await planPayment(this.opts, new Mirror(this.opts.mirrorUrl, this.deps.fetch), 'claim', `/chapter/cases/${encodeURIComponent(p.caseId)}/claims`, this.opts.trusteeAccountId, payer);
    return {
      plan,
      caseId: p.caseId,
      asset,
      amount: fromAtomic(amountAtomic, asset === 'HBAR' ? HBAR_DECIMALS : USDC_DECIMALS),
      body: { amount: amountAtomic.toString(), evidenceTxIds: p.evidenceTxIds, ...(p.note ? { note: p.note } : {}) },
    };
  }

  override async secondaryAction(core: ClaimCore, client: Client, context: Context) {
    const signer = payerSigner(client, context);
    const res = await pay(this.deps, core.plan, core.body, signer);
    if (res.httpStatus < 200 || res.httpStatus >= 300) throw failureOf(res, `Fiduciary claim in case ${core.caseId}`);
    const c = unwrap<{ claimId: string; status: string; asset?: string }>(res.body).data;
    if (!c?.claimId) throw new Error('Fiduciary accepted the payment but returned no claimId');
    const payment = paymentView(res);
    return {
      raw: {
        transactionId: payment.transactionId,
        accountId: signer.accountId,
        caseId: core.caseId,
        claimId: c.claimId,
        claimStatus: c.status,
        asset: c.asset ?? core.asset,
        amount: core.amount,
        amountAtomic: core.body.amount,
        evidenceTxIds: core.body.evidenceTxIds,
        payment,
        links: { case: `${baseUrlOf(this.opts)}/chapter/cases/${encodeURIComponent(core.caseId)}`, claimant: hashscan.account(signer.accountId), feeTx: payment.link },
      },
      humanMessage: `Claim ${c.claimId} filed in case ${core.caseId} for ${core.amount} ${core.asset} (status ${c.status}; it is docketed once the fee settles and then ruled on).${payment.amount ? ` Fee ${payment.amount} ${payment.asset}${payment.link ? `, tx ${payment.link}` : ''}.` : ''}`,
    };
  }
}
