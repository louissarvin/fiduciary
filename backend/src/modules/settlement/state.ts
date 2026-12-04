import { z } from 'zod';
import type { CreateProgress, SettleProgress } from './cca.ts';

// Shapes settlement keeps in Case.auction and Case.closeResult (JSON columns).

const Addr = z.string().regex(/^0x[0-9a-fA-F]{40}$/);

export const AuctionStateSchema = z.object({
  phase: z.enum(['CREATING', 'LIVE', 'SETTLING', 'SETTLED']),
  attempts: z.number().int().default(0),
  durationBlocks: z.string(),
  shares: Addr.optional(),
  auction: Addr.optional(),
  startBlock: z.string().optional(),
  endBlock: z.string().optional(),
  floorQ96: z.string().optional(),
  create: z.custom<CreateProgress>(),
  settle: z.custom<SettleProgress>().optional(),
  bids: z.string().default('0'),
  checkpointedBids: z.string().default('0'),
  lastCheckpointTx: z.string().optional(),
  lastPriceQ96: z.string().optional(),
  docketedPriceQ96: z.string().optional(),
  winner: Addr.nullable().optional(),
  // Absent on rows settled before the required-raise fix; treat absent as graduated.
  graduated: z.boolean().optional(),
  noWinnerReason: z.string().nullable().optional(),
  proceedsMicro: z.string().optional(),
  sepoliaGasUsed: z.string().optional(),
  // Absent on Sepolia rows (all rows before the Hedera path); pinned at open so env changes never move a live auction.
  chain: z.enum(['sepolia', 'hedera']).optional(),
  currency: z
    .object({ address: Addr, kind: z.enum(['USD_STABLE', 'TEST']), decimals: z.number().int().optional(), symbol: z.string().optional() })
    .optional(),
  validationHook: Addr.optional(),
  minBidMicro: z.string().regex(/^\d{1,15}$/).optional(),
  gasBudgetHbar: z.string().optional(),
  proceedsAtomic: z.string().optional(),
  chainGasUsed: z.string().optional(),
  error: z.string().optional()
});
export type AuctionState = z.infer<typeof AuctionStateSchema>;

export const parseAuction = (v: unknown): AuctionState | null => {
  const r = AuctionStateSchema.safeParse(v);
  return r.success ? r.data : null;
};

/** Close lifecycle: BUILDING (locked), SUBMITTED (batch id known), FINALIZING (money moved), DONE (docketed and booked). */
export const CloseStateSchema = z.object({
  phase: z.enum(['BUILDING', 'SUBMITTED', 'FINALIZING', 'DONE', 'FAILED']),
  prevStatus: z.string(),
  outerId: z.string().optional(),
  innerIds: z.array(z.string()).optional(),
  specs: z.array(z.object({ kind: z.enum(['TOPUP', 'PAYOUT', 'NFT']), lines: z.array(z.number()).optional(), memo: z.string() })).optional(),
  waterfall: z.custom<Record<string, unknown>>().optional(),
  waterfallHash: z.string().optional(),
  lines: z
    .array(
      z.object({
        account: z.string(),
        role: z.string(),
        claimId: z.string().nullable(),
        usdcMicro: z.string(),
        tinybar: z.string(),
        // Set when the payee could not be paid and the line went to the trustee in escrow.
        escrowFor: z.string().optional(),
        escrowReason: z.string().optional()
      })
    )
    .optional(),
  topupTinybar: z.string().optional(),
  microUsdPerHbar: z.string().optional(),
  priceSource: z.string().optional(),
  nft: z.object({ agentId: z.string(), from: z.string(), to: z.string() }).nullable().optional(),
  nftSkipped: z.string().nullable().optional(),
  bytes: z.number().optional(),
  status: z.string().optional(),
  inners: z.array(z.object({ txId: z.string(), status: z.string() })).optional(),
  attempts: z.array(z.object({ outerId: z.string().nullable(), status: z.string(), at: z.string() })).default([]),
  submittedAt: z.string().optional(),
  // Deposits after consent are left in the estate so they cannot change the consented waterfall.
  surplusTinybar: z.string().optional(),
  surplusUsdcMicro: z.string().optional()
});
export type CloseState = z.infer<typeof CloseStateSchema>;

export const parseClose = (v: unknown): CloseState | null => {
  const r = CloseStateSchema.safeParse(v);
  return r.success ? r.data : null;
};

/** A ResponseCode-like token passes; free text (SDK/RPC error messages) collapses to FAILED. */
export const publicCode = (s: unknown) => (typeof s === 'string' && /^[A-Z_]{3,64}$/.test(s) ? s : 'FAILED');

/** Key in a CONSENT_REQUEST docket payload carrying the sha256 of the waterfall the owner is asked to approve. */
export const CONSENT_HASH_FIELD = 'waterfallHash';

/** Waterfall hash a CONSENT_REQUEST payload binds consent to; null for requests docketed before hashes were bound. */
export function consentRequestHash(payload: unknown): string | null {
  const v = (payload as Record<string, unknown> | null)?.[CONSENT_HASH_FIELD];
  return typeof v === 'string' && /^[0-9a-f]{64}$/.test(v) ? v : null;
}

/** HBAR price pinned in a CONSENT_REQUEST so the close re-values at the consented price; null on older rows. */
export function consentRequestPrice(payload: unknown): bigint | null {
  const v = (payload as Record<string, unknown> | null)?.microUsdPerHbar;
  return typeof v === 'string' && /^[1-9]\d{0,18}$/.test(v) ? BigInt(v) : null;
}

/** Estate balances pinned in a CONSENT_REQUEST (raw account tinybar, USDC); null on older rows. */
export function consentRequestEstate(payload: unknown): { tinybar: bigint; usdcMicro: bigint } | null {
  const p = payload as Record<string, unknown> | null;
  const ok = (v: unknown): v is string => typeof v === 'string' && /^\d{1,20}$/.test(v);
  return ok(p?.estateTinybar) && ok(p?.estateUsdcMicro) ? { tinybar: BigInt(p.estateTinybar), usdcMicro: BigInt(p.estateUsdcMicro) } : null;
}
