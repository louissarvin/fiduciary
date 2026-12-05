import { z } from 'zod';
import type { Client } from '@hiero-ledger/sdk';
import { BaseTransactionTool, type Context } from '@hashgraph/hedera-agent-kit';
import { baseUrlOf, EntityId, LIST_PRICE_USD, USDC_DECIMALS, type ResolvedOptions } from '../config.ts';
import { hashscan, Mirror } from '../mirror.ts';
import { fromAtomic, sleep } from '../units.ts';
import { defaultDeps, failureOf, parseParams, getJson, pay, payerSigner, paymentView, planPayment, unwrap, type Deps, type PaymentPlan } from './common.ts';

export const REQUEST_AUDIT_TOOL = 'fiduciary_request_audit_tool';

export const requestAuditParams = z
  .object({
    accountId: EntityId.describe('Hedera account of the agent to audit, e.g. 0.0.12345'),
    ledgerTopicId: EntityId.optional().describe("HCS topic holding the agent's own ledger, checked against on-chain activity"),
    endpointUrl: z.url({ protocol: /^https$/ }).max(2048).optional().describe("The agent's paid https x402 endpoint; Fiduciary makes one small test purchase"),
    agentId: z.string().regex(/^(0|[1-9]\d{0,30})$/).optional().describe('ERC-8004 agent id, so the opinion is also posted as reputation feedback'),
  })
  .strict();
export type RequestAuditParams = z.infer<typeof requestAuditParams>;

const TERMINAL = new Set(['done', 'untied', 'failed']);

type Figures = Record<string, string | number> & { revenueUsdMicro?: string; armsLengthRevenueUsdMicro?: string; relatedRevenueUsdMicro?: string; costsUsdMicro?: string };
type AuditView = {
  id: string;
  status: string;
  opinion: string | null;
  figures: Figures | null;
  findings: { code: string; score?: number | null; detail?: string }[] | null;
  tieOut?: unknown;
  error?: string | null;
  links?: Record<string, string | null>;
};

const usd = (micro: string | undefined) => (micro && /^-?\d+$/.test(micro) ? fromAtomic(BigInt(micro), USDC_DECIMALS) : null);

/** Opinion, figures (USD as decimal strings), findings and HashScan links in one JSON-safe object. */
export function shapeAuditResult(p: RequestAuditParams, auditId: string, opinionUrl: string, view: AuditView | null, payment: ReturnType<typeof paymentView>) {
  const f = view?.figures ?? null;
  const status = view?.status ?? 'queued';
  const raw = {
    transactionId: payment.transactionId,
    accountId: p.accountId,
    auditId,
    auditStatus: status,
    opinion: view?.opinion ?? null,
    figures: f,
    figuresUsd: f && {
      revenue: usd(f.revenueUsdMicro),
      armsLengthRevenue: usd(f.armsLengthRevenueUsdMicro),
      relatedRevenue: usd(f.relatedRevenueUsdMicro),
      costs: usd(f.costsUsdMicro),
    },
    findings: view?.findings ?? [],
    tieOut: view?.tieOut ?? null,
    payment,
    links: { ...(view?.links ?? {}), audit: opinionUrl, account: hashscan.account(p.accountId), feeTx: payment.link },
  };
  const head = TERMINAL.has(status)
    ? status === 'done'
      ? `Fiduciary audit ${auditId} of ${p.accountId}: ${raw.opinion ?? 'no opinion'}.`
      : `Fiduciary audit ${auditId} of ${p.accountId} ended ${status}${status === 'untied' ? ' (books did not tie to the live balance, so no opinion was issued)' : ''}.`
    : `Fiduciary audit ${auditId} of ${p.accountId} is still ${status}; check ${opinionUrl} later.`;
  const figs = raw.figuresUsd?.revenue != null ? ` Revenue $${raw.figuresUsd.revenue} (arm's length $${raw.figuresUsd.armsLengthRevenue ?? '?'}), costs $${raw.figuresUsd.costs ?? '?'}.` : '';
  const finds = raw.findings.length ? ` Findings: ${raw.findings.map((x) => x.code).join(', ')}.` : '';
  const fee = payment.amount ? ` Fee ${payment.amount} ${payment.asset}${payment.link ? `, tx ${payment.link}` : ''}.` : '';
  return { raw, humanMessage: `${head}${figs}${finds} Opinion: ${opinionUrl}.${fee}` };
}

export async function pollAudit(deps: Deps, base: string, auditId: string, timeoutMs: number, pollMs: number): Promise<AuditView | null> {
  const deadline = Date.now() + timeoutMs;
  let delay = pollMs;
  let view: AuditView | null = null;
  while (Date.now() < deadline) {
    await sleep(Math.min(delay, Math.max(0, deadline - Date.now())));
    try {
      const r = await getJson<AuditView>(deps, `${base}/audit/${encodeURIComponent(auditId)}`);
      if (r.data) view = r.data;
    } catch {
      // transient: keep polling until the deadline
    }
    if (view && TERMINAL.has(view.status)) break;
    delay = Math.min(Math.ceil(delay * 1.5), 10_000);
  }
  return view;
}

export class RequestAuditTool extends BaseTransactionTool {
  method = REQUEST_AUDIT_TOOL;
  name = 'Fiduciary: request audit';
  description = `Buys an independent forensic audit of a Hedera agent account from Fiduciary (Hedera testnet), paid over x402 from this agent's account (list price $${LIST_PRICE_USD.audit}, in USDC or HBAR at the network rate). Waits for the opinion (CLEAN, QUALIFIED or ADVERSE) with revenue figures, findings and HashScan links.
Parameters:
- accountId (string, required): account to audit, e.g. 0.0.12345
- ledgerTopicId (string, optional): HCS topic with the agent's own ledger
- endpointUrl (string, optional): https x402 endpoint of the agent for one test purchase
- agentId (string, optional): ERC-8004 agent id`;
  parameters = requestAuditParams;

  constructor(
    private readonly opts: ResolvedOptions,
    private readonly deps: Deps = defaultDeps,
  ) {
    super();
  }

  override async normalizeParams(params: RequestAuditParams, context: Context, client: Client): Promise<RequestAuditParams> {
    const p = parseParams(requestAuditParams, params);
    payerSigner(client, context);
    return p;
  }

  // Plans the payment only, so policies at postCoreActionHook can block it before anything is signed.
  override async coreAction(p: RequestAuditParams, context: Context, client: Client): Promise<{ plan: PaymentPlan; body: RequestAuditParams }> {
    const signer = payerSigner(client, context);
    const plan = await planPayment(this.opts, new Mirror(this.opts.mirrorUrl, this.deps.fetch), 'audit', '/audit', this.opts.auditorAccountId, signer.accountId);
    return { plan, body: p };
  }

  override async secondaryAction(core: { plan: PaymentPlan; body: RequestAuditParams }, client: Client, context: Context) {
    const res = await pay(this.deps, core.plan, core.body, payerSigner(client, context));
    if (res.httpStatus !== 202 && res.httpStatus !== 200) throw failureOf(res, 'Fiduciary audit request');
    const accepted = unwrap<{ auditId: string; opinionUrl: string }>(res.body).data;
    if (!accepted?.auditId) throw new Error('Fiduciary accepted the payment but returned no auditId');
    const base = baseUrlOf(this.opts);
    const view = await pollAudit(this.deps, base, accepted.auditId, this.opts.auditTimeoutMs, this.opts.auditPollMs);
    return shapeAuditResult(core.body, accepted.auditId, accepted.opinionUrl ?? `${base}/audit/${accepted.auditId}`, view, paymentView(res));
  }
}
