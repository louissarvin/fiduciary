import {
  AccountId,
  BatchTransaction,
  Client,
  ContractExecuteTransaction,
  ContractId,
  Hbar,
  PrivateKey,
  Status,
  TokenId,
  TransactionReceiptQuery,
  TransferTransaction,
  type Transaction
} from '@hiero-ledger/sdk';
import { hexToBytes, type Hex } from 'viem';

// HIP-551 close batch (research/19 sections 1.3 to 1.8, research/24 section 5).

export const MAX_INNERS = 50;
// Network cap is 6,144 bytes; keep headroom for estimator error.
export const MAX_BATCH_BYTES = 6_000;
// One CryptoTransfer allows 10 HBAR and 10 token adjustments: 9 recipients plus the estate debit.
export const MAX_LINES_PER_INNER = 9;
export const NFT_GAS = 120_000;

export interface PayoutLine {
  account: string;
  usdcMicro: bigint;
  tinybar: bigint;
}

export type InnerSpec =
  | { kind: 'TOPUP'; tinybar: bigint; memo: string }
  | { kind: 'PAYOUT'; lines: number[]; memo: string }
  | { kind: 'NFT'; calldata: Hex; memo: string };

export interface ClosePlanInput {
  caseId: string;
  tag: string; // short waterfall hash prefix, carried in every memo
  lines: PayoutLine[];
  topupTinybar: bigint;
  nftCalldata?: Hex;
}

// Measured offline with ECDSA keys (scripts/batch-close-smoke.ts prints the real size): outer body plus its
// signature about 154 B; a payout inner about 230 B + memo + 13 B per balance adjustment; the NFT inner about
// 230 B + calldata. Each constant rounds up so the estimate is an upper bound.
const OUTER_BYTES = 160;
const INNER_BASE_BYTES = 230;
const ADJUSTMENT_BYTES = 13;

const adjustments = (lines: PayoutLine[]) => {
  const usdc = lines.filter((l) => l.usdcMicro > 0n).length;
  const hbar = lines.filter((l) => l.tinybar > 0n).length;
  return (usdc ? usdc + 1 : 0) + (hbar ? hbar + 1 : 0);
};

/** Upper-bound wire size of the signed outer batch for a plan. */
export function estimateBatchBytes(specs: InnerSpec[], lines: PayoutLine[]): number {
  let bytes = OUTER_BYTES;
  for (const s of specs) {
    bytes += INNER_BASE_BYTES + new TextEncoder().encode(s.memo).length;
    if (s.kind === 'TOPUP') bytes += 2 * ADJUSTMENT_BYTES;
    else if (s.kind === 'PAYOUT') bytes += ADJUSTMENT_BYTES * adjustments(s.lines.map((i) => lines[i]!));
    else bytes += (s.calldata.length - 2) / 2 + 20;
  }
  return bytes;
}

/** Inner layout: optional proceeds top-up first, payouts (one per line, or grouped if that is too big), NFT last. */
export function planInners(x: ClosePlanInput): InnerSpec[] {
  const memo = (what: string) => `fiduciary:close:${x.caseId}:${what}:${x.tag}`;
  const head: InnerSpec[] = x.topupTinybar > 0n ? [{ kind: 'TOPUP', tinybar: x.topupTinybar, memo: memo('proceeds') }] : [];
  const tail: InnerSpec[] = x.nftCalldata ? [{ kind: 'NFT', calldata: x.nftCalldata, memo: memo('identity') }] : [];
  const live = x.lines.map((l, i) => ({ l, i })).filter(({ l }) => l.usdcMicro > 0n || l.tinybar > 0n);

  for (const per of [1, MAX_LINES_PER_INNER]) {
    const pays: InnerSpec[] = [];
    for (let k = 0; k < live.length; k += per) {
      pays.push({ kind: 'PAYOUT', lines: live.slice(k, k + per).map((e) => e.i), memo: memo(`pay${pays.length + 1}`) });
    }
    const specs = [...head, ...pays, ...tail];
    if (specs.length <= MAX_INNERS && estimateBatchBytes(specs, x.lines) <= MAX_BATCH_BYTES) return specs;
  }
  throw new Error(`close does not fit one batch: ${live.length} lines`);
}

const asHbar = (tinybar: bigint) => Hbar.fromTinybars(tinybar.toString());

function payoutTx(estate: AccountId, usdc: TokenId, lines: PayoutLine[]) {
  // Same account twice in one CryptoTransfer is rejected, so merge first.
  const byAccount = new Map<string, { usdc: bigint; tinybar: bigint }>();
  for (const l of lines) {
    const t = byAccount.get(l.account) ?? { usdc: 0n, tinybar: 0n };
    t.usdc += l.usdcMicro;
    t.tinybar += l.tinybar;
    byAccount.set(l.account, t);
  }
  const tx = new TransferTransaction();
  let usdcOut = 0n;
  let tinyOut = 0n;
  for (const [account, a] of byAccount) {
    if (a.usdc > 0n) tx.addTokenTransfer(usdc, account, a.usdc);
    if (a.tinybar > 0n) tx.addHbarTransfer(account, asHbar(a.tinybar));
    usdcOut += a.usdc;
    tinyOut += a.tinybar;
  }
  if (usdcOut > 0n) tx.addTokenTransfer(usdc, estate, -usdcOut);
  if (tinyOut > 0n) tx.addHbarTransfer(estate, asHbar(-tinyOut));
  return tx;
}

export interface BuildInput {
  client: Client; // TRUSTEE: inner payer, outer payer and msg.sender of the NFT call
  batchKey: PrivateKey; // TRUSTEE key; also the estate key, so batchify's signature authorizes estate debits
  trustee: string;
  estate: string;
  usdcTokenId: string;
  identityContract?: string;
  lines: PayoutLine[];
  specs: InnerSpec[];
}

/** Builds and freezes the batch. Inner tx ids are stamped now: submit within ~2 minutes. */
export async function buildCloseBatch(x: BuildInput) {
  const estate = AccountId.fromString(x.estate);
  const trustee = AccountId.fromString(x.trustee);
  const usdc = TokenId.fromString(x.usdcTokenId);
  const inners: Transaction[] = x.specs.map((s) => {
    if (s.kind === 'TOPUP') {
      return new TransferTransaction()
        .addHbarTransfer(trustee, asHbar(-s.tinybar))
        .addHbarTransfer(estate, asHbar(s.tinybar))
        .setTransactionMemo(s.memo);
    }
    if (s.kind === 'PAYOUT') return payoutTx(estate, usdc, s.lines.map((i) => x.lines[i]!)).setTransactionMemo(s.memo);
    if (!x.identityContract) throw new Error('NFT inner without identity contract');
    return new ContractExecuteTransaction()
      .setContractId(ContractId.fromString(x.identityContract))
      .setGas(NFT_GAS)
      .setFunctionParameters(hexToBytes(s.calldata))
      .setTransactionMemo(s.memo);
  });
  if (inners.some((t, i) => t instanceof ContractExecuteTransaction && i !== inners.length - 1)) {
    throw new Error('contract op must be the last inner');
  }
  for (const t of inners) await t.batchify(x.client, x.batchKey.publicKey);
  const batch = new BatchTransaction().setInnerTransactions(inners).freezeWith(x.client);
  await batch.sign(x.batchKey);
  const bytes = await batch.size;
  if (bytes > 6_144) throw new Error(`batch ${bytes} B over the 6,144 B limit`);
  return {
    batch,
    bytes,
    outerId: batch.transactionId!.toString(),
    innerIds: batch.innerTransactionIds.map((id) => id!.toString())
  };
}

export interface BatchOutcome {
  outerId: string;
  status: string;
  inners: { txId: string; status: string }[];
}

type MirrorLookup = (outerSdkId: string) => Promise<{ txId: string; status: string }[] | null>;

/**
 * Submits a built batch and resolves statuses. On success every inner is read with
 * setValidateStatus(false); on failure per-inner codes come from the mirror (inners after the culprit never ran).
 */
export async function executeBatch(client: Client, built: Awaited<ReturnType<typeof buildCloseBatch>>, mirrorInners: MirrorLookup) {
  await built.batch.execute(client);
  return batchOutcome(client, built.outerId, built.innerIds, mirrorInners);
}

export async function batchOutcome(client: Client, outerId: string, innerIds: string[], mirrorInners: MirrorLookup): Promise<BatchOutcome> {
  const outer = await new TransactionReceiptQuery().setTransactionId(outerId).setValidateStatus(false).execute(client);
  const status = outer.status.toString();
  if (outer.status === Status.Success) {
    const inners = [];
    for (const id of innerIds) {
      const r = await new TransactionReceiptQuery().setTransactionId(id).setValidateStatus(false).execute(client);
      inners.push({ txId: id, status: r.status.toString() });
    }
    return { outerId, status, inners };
  }
  const fromMirror = (await mirrorInners(outerId)) ?? [];
  const found = new Map(fromMirror.map((r) => [r.txId, r.status]));
  return { outerId, status, inners: innerIds.map((id) => ({ txId: id, status: found.get(id) ?? 'NOT_EXECUTED' })) };
}
