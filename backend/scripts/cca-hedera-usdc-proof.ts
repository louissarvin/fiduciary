// Real Hedera testnet USDC (HTS 0.0.429274) CCA through the settlement worker's own calls: hederaMarket -> createAuction
// (auto-associating factory) -> placeBid x2 -> dust bid refused by MinBidHook -> settleAuction (BidExited fills, majority
// winner, USDC swept to TRUSTEE). Bidders: HAIKU_OWNER (demo agent owner) and AUDITOR (Fiduciary's own account).
// Usage: bun scripts/cca-hedera-usdc-proof.ts   (writes scripts/out/cca-hedera-usdc-proof.json)
import { createWalletClient, erc20Abi, http, parseAbi, type Abi, type Address, type Hex } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { z } from 'zod';
import { env } from '../src/config/main-config.ts';
import { auditorEvmAccount, hederaPublic, hederaTestnet, trusteeEvmAccount } from '../src/lib/evm/clients.ts';
import { getTransaction, mirror } from '../src/lib/hedera/mirror.ts';
import { closeOperators } from '../src/lib/hedera/operators.ts';
import { toMirrorTxId } from '../src/lib/hedera/ids.ts';
import { hederaMarket } from '../src/modules/settlement/auction.ts';
import { proceedsNote } from '../src/modules/settlement/close.ts';
import {
  TxRevert,
  auctionAbi,
  checkpoint,
  createAuction,
  minBidHookAbi,
  placeBid,
  readAuction,
  revertReason,
  send,
  settleAuction,
  type CreateProgress,
  type Pub,
  type SettleProgress,
  type Wallet
} from '../src/modules/settlement/cca.ts';
import { HEDERA_TESTNET_USDC, HEDERA_TESTNET_USDC_ID, type CcaCurrency, ccaConfig, chainDocketFields, hederaProfile, minutesToBlocks, q96ToUsdMicro, toUsdMicro } from '../src/modules/settlement/cca-chain.ts';
import { CCA, SHARE_UNIT, atomicToQ96, caseIdToBytes32, floorPerShareMicro, fmtUsdc } from '../src/modules/settlement/cca-params.ts';
import type { AuctionState } from '../src/modules/settlement/state.ts';
import { hashscan, mirrorTx } from './cca-hedera-lib.ts';
import { contractInfo } from './cca-hedera-usdc-lib.ts';

const OUT = `${import.meta.dir}/out/cca-hedera-usdc-proof.json`;
const SUPPLY_SHARES = 10n;
const AUCTION_FLOOR_USD = '5'; // 0.5 USDC per share, required raise ~5 USDC
const BIDS = [
  { who: 'owner', amount: 6_000_000n, maxMicro: 1_000_000n },
  { who: 'auditor', amount: 2_000_000n, maxMicro: 700_000n }
] as const;
const DUST = 500_000n; // 0.5 USDC, below the hook minimum of 1 USDC
const DUST_GAS = 500_000n;

Object.assign(process.env, {
  CCA_CHAIN: 'hedera',
  CCA_DURATION_MINUTES: '4',
  CCA_HEDERA_CURRENCY: HEDERA_TESTNET_USDC,
  CCA_HEDERA_CURRENCY_KIND: 'usd-stable',
  CCA_HEDERA_GAS_BUDGET_HBAR: '15'
});
const cfg = ccaConfig();
if (!cfg.ok || !cfg.currency) throw new Error(cfg.ok ? 'no currency' : cfg.reason);
const keys = z.object({ HAIKU_OWNER_PRIVATE_KEY: z.string().regex(/^(0x)?[0-9a-fA-F]{64}$/) }).parse(process.env);
const hex = (k: string) => (k.startsWith('0x') ? k : `0x${k}`) as Hex;

const pub = hederaPublic as unknown as Pub;
const mk = (account: ReturnType<typeof privateKeyToAccount>) =>
  createWalletClient({ account, chain: hederaTestnet, transport: http(env.HEDERA_RPC_URL) }) as unknown as Wallet;
const wallets = { trustee: mk(trusteeEvmAccount), owner: mk(privateKeyToAccount(hex(keys.HAIKU_OWNER_PRIVATE_KEY))), auditor: mk(auditorEvmAccount) };
type Who = keyof typeof wallets;
const ACCOUNTS: Record<Who, { id: string; role: string }> = {
  trustee: { id: env.TRUSTEE_ACCOUNT_ID, role: 'TRUSTEE, Fiduciary settlement operator (creates, settles, receives proceeds)' },
  owner: { id: '0.0.10349727', role: 'HAIKU_OWNER, demo agent owner (bidder)' },
  auditor: { id: env.AUDITOR_ACCOUNT_ID, role: "AUDITOR, Fiduciary's own account (bidder)" }
};
const permit2Abi = parseAbi(['function approve(address token, address spender, uint160 amount, uint48 expiration)']);

type TxRow = { label: string; from: Who; hash: Hex; status: 'success' | 'reverted' };
const txs: TxRow[] = [];
const rec = (label: string, from: Who, hashes: (Hex | undefined)[]) => {
  for (const h of hashes) if (h && h !== '0x') txs.push({ label, from, hash: h, status: 'success' });
};
const out: Record<string, unknown> = { network: 'hedera-testnet', ranAt: new Date().toISOString(), caseId: `usdcbid${Date.now().toString(36)}`, accounts: ACCOUNTS };

/** Mirror USDC balance (atomic) and HBAR per account. */
async function snapshot() {
  const r: Record<string, { usdc: string; associated: boolean; hbarTinybar: number }> = {};
  for (const [who, a] of Object.entries(ACCOUNTS)) {
    const [acct, rel] = await Promise.all([
      mirror<{ balance: { balance: number } }>(`/api/v1/accounts/${a.id}`),
      mirror<{ tokens: { balance: number }[] }>(`/api/v1/accounts/${a.id}/tokens?token.id=${HEDERA_TESTNET_USDC_ID}`)
    ]);
    r[who] = { usdc: String(rel?.tokens[0]?.balance ?? 0), associated: !!rel?.tokens.length, hbarTinybar: acct?.balance.balance ?? 0 };
  }
  return r;
}
const waitFor = async (block: bigint) => {
  for (let head = await pub.getBlockNumber(); head < block; head = await pub.getBlockNumber()) {
    console.log(`  head ${head}, waiting for ${block}`);
    await Bun.sleep(Math.min(Number(block - head) * 2_000, 15_000));
  }
};

let stage = 'preflight';
try {
  for (const [who, a] of [['owner', '0x195bb591b771d4bfbeb3167d2e358b5a5ef039bf'], ['auditor', '0x718249524e4fcb5092675d3d0d1af797f164ac36']] as const) {
    if (wallets[who].account.address.toLowerCase() !== a) throw new Error(`${who} key does not match ${ACCOUNTS[who].id}`);
  }
  out.before = await snapshot();
  for (const b of BIDS) if (BigInt((out.before as Record<string, { usdc: string }>)[b.who]!.usdc) < b.amount) throw new Error(`${b.who} lacks USDC`);

  stage = 'createAuction';
  const durationBlocks = minutesToBlocks(cfg.durationMinutes, cfg.profile);
  const row: AuctionState = {
    phase: 'CREATING',
    attempts: 1,
    durationBlocks: durationBlocks.toString(),
    chain: 'hedera',
    currency: { address: cfg.currency.address, kind: cfg.currency.kind },
    validationHook: cfg.validationHook,
    minBidMicro: cfg.minBidMicro.toString(),
    gasBudgetHbar: '15',
    create: { supply: (SUPPLY_SHARES * SHARE_UNIT).toString(), durationBlocks: durationBlocks.toString(), floorMicroPerShare: floorPerShareMicro(AUCTION_FLOOR_USD, SUPPLY_SHARES).toString() },
    bids: '0',
    checkpointedBids: '0'
  };
  const { currency: cur, market } = await hederaMarket(pub, wallets.trustee, row);
  const c: CcaCurrency = { address: cur.address as Address, kind: cur.kind, decimals: cur.decimals!, symbol: cur.symbol! };
  let progress: CreateProgress = row.create;
  const created = await createAuction(pub, wallets.trustee, {
    name: 'USDC Proof Successor Shares',
    caseIdHex: caseIdToBytes32(out.caseId as string),
    progress,
    market,
    save: async (p) => void (progress = p)
  });
  rec('deploy SuccessorShares', 'trustee', [created.sharesTx]);
  rec('factory.create (USDC CCA)', 'trustee', [created.createTx]);
  rec('fund auction', 'trustee', [created.fundTx]);
  rec('onTokensReceived', 'trustee', [created.armTx]);
  Object.assign(out, {
    currency: cur,
    factory: market.factory,
    shares: created.shares,
    auction: { address: created.auction, ...(await contractInfo(created.auction)) },
    startBlock: created.startBlock,
    endBlock: created.endBlock,
    floorUsdPerShare: fmtUsdc(q96ToUsdMicro(BigInt(created.floorQ96), c)),
    requiredRaiseUsd: fmtUsdc(toUsdMicro(BigInt(created.requiredRaisedMicro!), c)),
    validationHook: created.validationHook,
    docketCreated: chainDocketFields(cfg.profile, c, created.auction)
  });
  console.log('created', created.auction, 'ends', created.endBlock);

  stage = 'wait start';
  await waitFor(BigInt(created.startBlock) + 1n);
  const bids: Record<string, unknown>[] = [];
  for (const b of BIDS) {
    stage = `placeBid ${b.who}`;
    const r = await placeBid(pub, wallets[b.who], created.auction, b.amount, b.maxMicro, { currency: HEDERA_TESTNET_USDC, tick: market.tick });
    rec(`bid ${b.who} (approve/permit2/submitBid)`, b.who, r.hashes);
    bids.push({ who: b.who, account: ACCOUNTS[b.who].id, bidId: r.bidId.toString(), amountUsdc: fmtUsdc(b.amount), maxUsdcPerShare: fmtUsdc(b.maxMicro), bidTx: r.bidTx });
    console.log(`bid ${b.who} id ${r.bidId}`);
  }
  out.bids = bids;

  // Permit2 pulls before the hook runs, so both allowances must cover the dust or the revert would not be the hook's.
  stage = 'dust';
  const dust: Record<string, unknown> = { amountUsdc: fmtUsdc(DUST) };
  dust.placeBidGuard = await placeBid(pub, wallets.owner, created.auction, DUST, 1_000_000n, { currency: HEDERA_TESTNET_USDC, tick: market.tick }).then(
    () => {
      throw new Error('placeBid accepted a dust bid');
    },
    (e: unknown) => (e as Error).message
  );
  const ap20 = await send(pub, wallets.owner, { to: HEDERA_TESTNET_USDC, abi: erc20Abi, functionName: 'approve', args: [CCA.permit2, DUST] });
  const exp = Number((await pub.getBlock()).timestamp) + 3600;
  const ap2 = await send(pub, wallets.owner, { to: CCA.permit2, abi: permit2Abi, functionName: 'approve', args: [HEDERA_TESTNET_USDC, created.auction, DUST, exp] });
  rec('dust allowances (USDC approve, Permit2 approve)', 'owner', [ap20.hash, ap2.hash]);
  const dustArgs = [atomicToQ96(1_000_000n, market.tick), DUST, wallets.owner.account.address, BigInt(created.floorQ96), '0x'] as const;
  const sim = await pub
    .simulateContract({ account: wallets.owner.account, address: created.auction, abi: [...auctionAbi, ...minBidHookAbi] as Abi, functionName: 'submitBid', args: dustArgs })
    .then(() => null, (e: unknown) => revertReason(e));
  if (!sim) throw new Error('dust submitBid simulated successfully');
  dust.simulatedRevert = sim;
  const dustHash = await wallets.owner.writeContract({ address: created.auction, abi: auctionAbi, functionName: 'submitBid', args: dustArgs, gas: DUST_GAS, chain: hederaTestnet, account: wallets.owner.account });
  const dustRc = await pub.waitForTransactionReceipt({ hash: dustHash, timeout: 180_000 });
  if (dustRc.status !== 'reverted') throw new Error(`dust bid did not revert: ${dustHash}`);
  txs.push({ label: 'dust submitBid 0.5 USDC (expected revert)', from: 'owner', hash: dustHash, status: 'reverted' });
  dust.tx = dustHash;
  out.dust = dust;

  stage = 'live';
  const cp = await checkpoint(pub, wallets.trustee, created.auction);
  rec('live checkpoint', 'trustee', [cp.hash]);
  const live = await readAuction(pub, created.auction);
  out.live = { bids: live.bids.toString(), priceUsdPerShare: fmtUsdc(q96ToUsdMicro(live.clearingPriceQ96, c, 'ceil')), raisedUsd: fmtUsdc(toUsdMicro(live.currencyRaised, c)) };

  stage = 'wait end';
  await waitFor(BigInt(created.endBlock));
  stage = 'settleAuction';
  let settle: SettleProgress = {};
  for (let i = 0; i < 5 && !settle.done; i++) {
    settle = await settleAuction(pub, wallets.trustee, { auction: created.auction, progress: settle, save: async (p) => void (settle = p) });
  }
  if (!settle.done) throw new Error('settle did not finish in 5 passes');
  rec('final checkpoint', 'trustee', [settle.finalCheckpointTx]);
  rec('sweepCurrency (USDC to TRUSTEE)', 'trustee', [settle.sweepCurrencyTx]);
  rec('sweepUnsoldTokens', 'trustee', [settle.sweepTokensTx]);
  for (const [id, h] of Object.entries(settle.exits ?? {})) rec(`exit bid ${id}`, 'trustee', [h]);
  for (const h of new Set(Object.values(settle.claims ?? {}))) rec('claimTokensBatch', 'trustee', [h]);

  // tickAuction SETTLED, hedera branch: swept atomic units to micro-USD.
  const proceedsAtomic = settle.graduated ? (settle.proceedsMicro ?? '0') : '0';
  const settledRow = { ...row, phase: 'SETTLED', currency: cur, settle, proceedsMicro: toUsdMicro(BigInt(proceedsAtomic), c).toString(), proceedsAtomic } as AuctionState;
  const sharesOf = (a: Address) => pub.readContract({ address: created.shares, abi: erc20Abi, functionName: 'balanceOf', args: [a] });
  out.settled = {
    graduated: !!settle.graduated,
    winner: settle.winner ?? null,
    winnerAccount: Object.entries(wallets).find(([, w]) => w.account.address.toLowerCase() === settle.winner?.toLowerCase())?.[0] ?? null,
    winnerTokens: settle.winnerTokens,
    noWinnerReason: settle.noWinnerReason ?? null,
    finalPriceUsdPerShare: fmtUsdc(q96ToUsdMicro(BigInt(settle.finalPriceQ96 ?? '0'), c, 'ceil')),
    fills: settle.fills,
    proceedsAtomic,
    proceedsUsd: fmtUsdc(toUsdMicro(BigInt(proceedsAtomic), c)),
    ledgerNote: proceedsNote(settledRow),
    docketSettled: chainDocketFields(hederaProfile(15n), c),
    sharesHeld: Object.fromEntries(await Promise.all((['owner', 'auditor', 'trustee'] as Who[]).map(async (w) => [w, (await sharesOf(wallets[w].account.address)).toString()])))
  };
} catch (e) {
  out.failure = { stage, error: e instanceof TxRevert ? `${e.functionName}: ${e.errorName}` : revertReason(e), detail: (e as Error).message };
  console.error(`FAILED at ${stage}:`, (e as Error).message);
}

try {
  await Bun.sleep(8_000); // mirror catches up with the last txs
  out.after = await snapshot();
  const rows: Record<string, unknown>[] = [];
  for (const t of txs) {
    const m = await mirrorTx(t.hash).catch(() => null);
    const id = m?.transactionId ? toMirrorTxId(m.transactionId) : null;
    const usdc = id
      ? (await getTransaction(id)).flatMap((x) => x.token_transfers.filter((tt) => tt.token_id === HEDERA_TESTNET_USDC_ID).map((tt) => ({ account: tt.account, amount: tt.amount })))
      : [];
    rows.push({ ...t, hederaTxId: m?.transactionId ?? null, hashscan: m ? hashscan(m.timestamp) : null, ...(usdc.length ? { usdcTransfers: usdc } : {}) });
  }
  out.txs = rows;
} finally {
  await Bun.write(OUT, `${JSON.stringify(out, (_k, v) => (typeof v === 'bigint' ? v.toString() : v), 2)}\n`);
  await closeOperators();
}
console.log(JSON.stringify({ failure: out.failure, settled: out.settled, before: out.before, after: out.after }, null, 2));
process.exit(out.failure ? 1 : 0);
