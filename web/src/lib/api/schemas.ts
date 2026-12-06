import { z } from 'zod'

const str = z.string().nullish()
const num = z.number().nullish()
const amount = z.union([z.string(), z.number()]).nullish()

export const Verdict = z.enum(['CLEAN', 'QUALIFIED', 'ADVERSE'])
export type Verdict = z.infer<typeof Verdict>

const Figures = z.object({
  sales: num,
  payers: num,
  marginPct: num,
  washScore: num,
  costsUsdMicro: amount,
  relatedSharePct: num,
  revenueUsdMicro: amount,
  independentPayers: num,
  armsLengthMarginPct: num,
  relatedRevenueUsdMicro: amount,
  armsLengthRevenueUsdMicro: amount,
})

const Finding = z.object({ code: z.string(), score: num, detail: str })

const Evidence = z.object({ kind: z.string(), detail: str, weight: num })

const Payer = z.object({
  account: z.string(),
  payments: num,
  usdMicro: amount,
  relatedness: num,
  class: str,
  evidence: z.array(Evidence).nullish(),
  link: str,
})

export const Opinion = z.object({
  id: z.string(),
  account: z.string(),
  source: str,
  members: z.array(z.string()).nullish(),
  agentId: str,
  ledgerTopicId: str,
  status: z.string(),
  opinion: Verdict.nullish(),
  figures: Figures.nullish(),
  findings: z.array(Finding).nullish(),
  hashes: z.record(z.string(), z.string()).nullish(),
  payers: z.array(Payer).nullish(),
  related: z.record(z.string(), z.string()).nullish(),
  reconciliation: z
    .object({
      topicId: str,
      entries: num,
      counts: z.record(z.string(), z.number()).nullish(),
      salesCoverage: num,
      overstatement: num,
      unrecordedCount: num,
    })
    .nullish(),
  testBuy: z
    .object({
      host: str,
      status: str,
      httpStatus: num,
      delivered: z.boolean().nullish(),
      latencyMs: num,
      reason: str,
    })
    .nullish(),
  opinionSeq: num,
  feedbackTx: str,
  createdAt: str,
  finishedAt: str,
  links: z
    .object({
      self: str,
      account: str,
      feeTx: str,
      opinionMessage: str,
      opinionTx: str,
      feedbackTx: str,
    })
    .nullish(),
})
export type Opinion = z.infer<typeof Opinion>

const AuditListItem = z.object({
  auditId: z.string(),
  account: z.string(),
  payer: z.string(),
  status: z.string(),
  opinion: Verdict.nullish(),
  date: z.string(),
  relation: z.enum(['DEMO', 'EXTERNAL']),
  relationReason: str,
  links: z.object({ account: str, feeTx: str, opinionMessage: str }),
})
export type AuditListItem = z.infer<typeof AuditListItem>

const AuditList = z.object({ total: z.number(), items: z.array(AuditListItem) })

export const Books = z.object({
  accounts: z.object({ auditor: z.string(), trustee: z.string() }),
  ledgerTopicId: str,
  pnl: z.object({
    revenueUsdMicro: z.string(),
    costUsdMicro: z.string(),
    profitUsdMicro: z.string(),
    equityInUsdMicro: z.string(),
    payingCustomers: z.number(),
    entries: z.number(),
    byCategory: z.record(z.string(), z.string()),
    byCounterparty: z
      .array(
        z.object({
          account: z.string(),
          relation: z.string(),
          revenueUsdMicro: z.string(),
          entries: z.number(),
          via: z.string().nullish(),
          debtor: z.string().nullish(),
        }),
      )
      .nullish(),
  }),
  network: z.object({
    auditsPublished: z.number(),
    cases: z.number(),
    batchCloses: z.number(),
    externalAudits: z.number(),
    demoAudits: z.number(),
    selfAudits: z.number(),
    erc8004Feedback: z.number(),
    accountsTouched: num,
    transactionsCaused: z
      .object({
        total: z.number(),
        auditor: z.number(),
        trustee: z.number(),
        estates: z.number(),
      })
      .nullish(),
    hcs: z
      .record(
        z.string(),
        z.object({ topicId: z.string(), messages: z.number() }),
      )
      .nullish(),
    hcsMessagesPublished: num,
    impactAsOf: str,
  }),
  selfAudit: z
    .object({
      label: z.string(),
      members: z.array(z.string()),
      auditId: z.string(),
      status: z.string(),
      opinion: Verdict.nullish(),
      figures: Figures.nullish(),
      findings: z.array(Finding).nullish(),
      hashes: z.record(z.string(), z.string()).nullish(),
      finishedAt: str,
      links: z
        .object({
          opinionMessage: str,
          opinionTx: str,
          accounts: z.array(z.string()).nullish(),
        })
        .nullish(),
    })
    .nullish(),
  audits: z.object({
    external: AuditList,
    demo: AuditList,
    demoAccounts: z.number(),
  }),
})
export type Books = z.infer<typeof Books>

/** Topic id of an HCS topic the backend publishes to, or null when it does not. */
export const hcsTopic = (books: Books | undefined, name: string) => {
  const hcs = books?.network.hcs
  return hcs && name in hcs ? hcs[name].topicId : null
}

export const CaseSummary = z.object({
  id: z.string(),
  account: z.string(),
  agentId: str,
  trigger: z.string(),
  status: z.string(),
  chapter: str,
  estateAccount: str,
  claimsCloseAt: str,
  createdAt: z.string(),
  updatedAt: z.string(),
})
export type CaseSummary = z.infer<typeof CaseSummary>

export const CaseList = z.object({
  cases: z.array(CaseSummary),
  nextCursor: str,
})

const DocketEvent = z.object({
  id: z.string(),
  type: z.string(),
  payload: z.record(z.string(), z.unknown()),
  hcsSeq: num,
  txId: str,
  createdAt: z.string(),
})
export type DocketEvent = z.infer<typeof DocketEvent>

const Claim = z.object({
  id: z.string(),
  claimant: z.string(),
  cls: str,
  amountAtomic: str,
  asset: str,
  note: str,
  status: z.string(),
  ruling: str,
  allowedAtomic: str,
  reasons: z.array(z.string()).nullish(),
  relatedness: num,
  docketSeq: num,
})
export type Claim = z.infer<typeof Claim>

const WaterfallLine = z.object({
  role: z.string(),
  account: z.string(),
  tinybar: str,
  usdMicro: str,
  usdcMicro: str,
})

export const CaseDetail = z.object({
  id: z.string(),
  account: z.string(),
  agentId: str,
  trigger: z.string(),
  triggerDetail: z
    .object({
      asset: str,
      reasons: z.array(z.string()).nullish(),
      runwayHours: num,
    })
    .nullish(),
  status: z.string(),
  estateAccount: str,
  claimsCloseAt: str,
  chapter: str,
  closeTxId: str,
  createdAt: z.string(),
  events: z.array(DocketEvent),
  payouts: z.array(
    z.object({
      id: z.string(),
      account: z.string(),
      role: z.string(),
      usdcAtomic: str,
      tinybar: str,
      status: z.string(),
    }),
  ),
  stalled: z.boolean().nullish(),
  decision: z
    .object({
      chapter: str,
      liquidationValueUsd: str,
      goingConcernValueUsd: str,
      auctionFloorUsd: str,
      supply: str,
      rationale: z.array(z.string()).nullish(),
      decidedAt: str,
    })
    .nullish(),
  turnover: z.object({ ledgerAsset: str, estateFloatTinybar: str }).nullish(),
  closeResult: z
    .object({
      waterfall: z
        .object({
          lines: z.array(WaterfallLine),
          feeMicro: str,
          estateMicro: str,
        })
        .nullish(),
      waterfallHash: str,
      outerId: str,
      microUsdPerHbar: str,
      priceSource: str,
      status: str,
    })
    .nullish(),
  claims: z.array(Claim),
  truncated: z.object({ claims: z.boolean(), events: z.boolean() }).nullish(),
  docketTopicId: str,
})
export type CaseDetail = z.infer<typeof CaseDetail>

export const Auction = z.object({
  caseId: z.string(),
  phase: z.string(),
  chainId: num,
  currency: z.object({ address: str, symbol: str, decimals: num }).nullish(),
  currencyLabel: str,
  shares: str,
  auction: str,
  startBlock: str,
  endBlock: str,
  floorUsdcPerShare: str,
  bids: num,
  latest: z
    .object({
      block: z.string(),
      priceUsdcPerShare: z.string(),
      raisedUsdc: z.string(),
      at: z.string(),
    })
    .nullish(),
  result: z
    .object({
      graduated: z.boolean().nullish(),
      winner: str,
      noWinnerReason: str,
      proceedsUsdc: str,
      finalPriceUsdcPerShare: str,
      sweepCurrencyTx: str,
    })
    .nullish(),
  txs: z.object({ create: str, fund: str, arm: str }).nullish(),
  history: z
    .array(
      z.object({
        block: z.string(),
        priceUsdcPerShare: z.string(),
        raisedUsdc: z.string(),
        at: z.string(),
      }),
    )
    .nullish(),
})
export type Auction = z.infer<typeof Auction>

export const Readiness = z.object({
  status: z.string(),
  degraded: z.array(z.string()),
  checks: z.array(z.object({ name: z.string(), ok: z.boolean() })),
  auction: z
    .object({
      ok: z.boolean(),
      chain: str,
      chainId: num,
      currency: z.object({ address: str, kind: str }).nullish(),
      validationHook: str,
      minBidMicro: str,
      durationMinutes: num,
    })
    .nullish(),
})
export type Readiness = z.infer<typeof Readiness>

export const Enrollment = z.object({
  id: z.string(),
  account: z.string(),
  agentId: str,
  owner: str,
  ownerAccount: str,
  ledgerTopicId: str,
  hbarAllowance: str,
  usdcAllowance: str,
  status: z.string(),
  lastHeartbeatTs: str,
  lastRunwayHours: num,
  createdAt: z.string(),
  cases: z
    .array(
      z.object({
        id: z.string(),
        status: z.string(),
        trigger: z.string(),
        createdAt: z.string(),
      }),
    )
    .nullish(),
})
export type Enrollment = z.infer<typeof Enrollment>

export const Waterfall = z.object({
  caseId: z.string(),
  status: str,
  executed: z.boolean(),
  batchTxId: str,
  waterfallHash: str,
  waterfall: z.unknown().nullish(),
  lines: z.array(z.unknown()).nullish(),
})
export type Waterfall = z.infer<typeof Waterfall>

// Paid POST responses (enveloped). Shapes mirror the route handlers.
export const AuditAccepted = z.object({
  auditId: z.string(),
  status: z.string(),
  opinionUrl: str,
})
export const ClaimAccepted = z.object({
  claimId: z.string(),
  status: z.string(),
  asset: str,
})
export const EnrollAccepted = z.object({
  enrollmentId: z.string(),
  status: z.string(),
  heartbeatTopicId: str,
  heartbeatEverySec: num,
})
export const Premortem = z.object({
  premortemId: z.string(),
  accountId: z.string(),
  basis: str,
  asset: str,
  runwayHours: num,
  prepaidLiability: amount,
  payables: amount,
  cash: amount,
  freeCash: amount,
  risk: str,
  ledgerTopicId: str,
  customers: num,
  lastHeartbeatTs: str,
  petitionFiled: z.boolean().nullish(),
  issues: z.array(z.unknown()).nullish(),
})
export type Premortem = z.infer<typeof Premortem>

// Unenveloped discovery documents.
const Resource = z.object({
  name: z.string(),
  method: z.string(),
  url: z.string(),
  priceUsd: z.string(),
  payTo: z.string(),
})
export type CatalogResource = z.infer<typeof Resource>

export const Ucp = z.object({
  ucp: z.object({
    payment_handlers: z.record(
      z.string(),
      z.array(
        z.object({
          id: z.string(),
          config: z.object({
            network: z.string(),
            facilitator: str,
            resources: z.array(Resource),
          }),
        }),
      ),
    ),
  }),
})

export type Ucp = z.infer<typeof Ucp>

export const AgentDescriptor = z.object({
  name: z.string(),
  description: str,
  url: str,
  identity: z
    .object({
      uaid: str,
      erc8004: z.object({
        agentId: z.string(),
        agentRegistry: z.string(),
        owner: str,
      }),
      registrationUrl: str,
    })
    .nullish(),
  profile: z
    .object({
      properties: z
        .object({ topics: z.partialRecord(z.string(), z.string()).nullish() })
        .nullish(),
    })
    .nullish(),
})
export type AgentDescriptor = z.infer<typeof AgentDescriptor>

export const AgentRegistration = z.object({
  name: z.string(),
  description: str,
  active: z.boolean().nullish(),
  x402Support: z.boolean().nullish(),
  supportedTrust: z.array(z.string()).nullish(),
  services: z.array(z.object({ name: z.string(), endpoint: z.string() })),
  registrations: z.array(
    z.object({ agentId: z.number(), agentRegistry: z.string() }),
  ),
})
export type AgentRegistration = z.infer<typeof AgentRegistration>

const Party = z.object({ evm: z.string(), account: str })
export const AgentApi = z.object({
  agentId: z.string(),
  registry: z.string(),
  owner: Party,
  agentWallet: Party.nullish(),
  agentUri: str,
  registrationSource: z.string(),
  registration: z
    .object({
      name: str,
      description: str,
      services: z.array(z.object({ name: z.string(), endpoint: z.string() })),
      x402Support: z.boolean().nullish(),
      active: z.boolean().nullish(),
    })
    .nullish(),
  reputation: z
    .object({
      count: z.string(),
      average: str,
    })
    .nullish(),
})
export type AgentApi = z.infer<typeof AgentApi>
