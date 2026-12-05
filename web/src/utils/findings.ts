import { humanize } from '@/utils/format'

const FINDINGS: Record<string, string> = {
  RELATED_SHARE_GE_50:
    'Half or more of the revenue comes from accounts closely tied to the audited agent.',
  RELATED_SHARE_GE_15:
    'A meaningful share of the revenue comes from closely tied accounts.',
  SUSPECT_SHARE_GE_25:
    'A quarter or more of the revenue comes from accounts with some signs of a link.',
  NO_INDEPENDENT_BUYER:
    'No paying account without a link to the agent was found.',
  FEWER_THAN_3_INDEPENDENT_BUYERS:
    'Fewer than three independent accounts have paid.',
  FEWER_THAN_5_SALES: 'Too few sales to say much about the books.',
  UNPRICED_REVENUE_ASSET:
    'Some revenue is in a token with no market price, so it is counted in units, not dollars.',
  RELATED_PARTY_REVENUE: 'Several payers are closely tied to the agent.',
  CIRCULAR_FLOW:
    'Money paid to the agent came from accounts the agent had paid or co-signed for.',
  CONCENTRATION: 'A few payers account for most of the revenue.',
  SELF_ISSUED_ASSET:
    'Sales were paid in a token controlled by accounts tied to the agent.',
  SELF_ISSUED_ASSET_GE_50:
    'Half or more of the sales were paid in a token controlled by tied accounts.',
  FRESH_PAYERS: 'Revenue came from accounts created shortly before they paid.',
  MACHINE_TIMING:
    'Payments arrive at machine-regular intervals, which can mean automated or staged activity.',
  TEST_BUY_PAID:
    'A test purchase from the agent’s paid endpoint went through and was delivered.',
  TIE_OUT_FAILED: 'The rebuilt books do not match live balances.',
  LEDGER_FOREIGN_MESSAGES:
    'The agent’s own ledger topic contains messages from other accounts.',
  LEDGER_SEQ_GAPS: 'The agent’s own ledger has gaps in its message sequence.',
  LEDGER_TOPIC_MUTABLE:
    'The agent’s ledger topic can still be edited by its admin key.',
  LEDGER_COVERAGE_LT_90:
    'The agent’s ledger covers less than 90% of the sales seen on chain.',
  LEDGER_OVERSTATED_GT_5:
    'The agent’s ledger reports more revenue than the chain shows.',
  LEDGER_OVERSTATED_GT_25:
    'The agent’s ledger reports far more revenue than the chain shows.',
  NO_LEDGER: 'The agent keeps no ledger to compare against.',
}

const CLASSES: Record<string, string> = {
  ARMS_LENGTH: 'Independent',
  RELATED: 'Related',
  SUSPECT: 'Some link',
}

export const hasSentence = (code: string) => code in FINDINGS

/** Plain sentence for a finding code. Falls back to the backend detail, never the raw code. */
export const findingSentence = (code: string, detail?: string | null) =>
  (hasSentence(code) ? FINDINGS[code] : undefined) ?? detail ?? humanize(code)

export const payerClass = (c: string) => CLASSES[c] ?? humanize(c)
