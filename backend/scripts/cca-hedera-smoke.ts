// Live smoke of the settlement worker's Hedera CCA path without a bankruptcy case: the same createAuction, placeBid,
// readAuction, checkpoint and settleAuction calls, market built as auction.ts hederaMarket does, CCA_* env set in-process.
// Bidders: HAIKU_OWNER and TRUSTEE (both hold tUSD). Also proves MinBidHook rejects a dust bid on chain.
// Usage: bun scripts/cca-hedera-smoke.ts [--preflight]   (writes scripts/out/cca-hedera-smoke.json)
//        bun scripts/cca-hedera-smoke.ts --resume <recovery.json>   settles a run that failed mid-auction, merging the
//        recovery txs (label, from, hash, status) and notes into the same out file.
import { createWalletClient, erc20Abi, http, parseAbi, type Abi, type Address, type Hex } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { z } from 'zod';
import { env } from '../src/config/main-config.ts';
import { hederaPublic, hederaTestnet, trusteeEvmAccount } from '../src/lib/evm/clients.ts';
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
  type ChainMarket,
  type CreateProgress,
  type Pub,
  type SettleProgress,
  type Wallet
} from '../src/modules/settlement/cca.ts';
import {
  assertDecimals,
  ccaConfig,
  chainDocketFields,
  fromUsdMicro,
  minutesToBlocks,
  q96ToUsdMicro,
  testCurrencyLabel,
  tickFor,
  toUsdMicro,
  type CcaCurrency
} from '../src/modules/settlement/cca-chain.ts';
import { CCA, SHARE_UNIT, atomicToQ96, caseIdToBytes32, floorPerShareMicro, fmtUsdc } from '../src/modules/settlement/cca-params.ts';
import { hashscan, mirrorTx } from './cca-hedera-lib.ts';

Object.assign(process.env, {
  CCA_CHAIN: 'hedera',
  CCA_DURATION_MINUTES: '3',
  CCA_HEDERA_CURRENCY: '0x557bd1524156d97a86fa87273e197a0d1981776f',
  CCA_HEDERA_CURRENCY_KIND: 'test',
  CCA_HEDERA_VALIDATION_HOOK: '0x508Eb90733c404D14297842177DdadE7AcDcAabe',
  CCA_HEDERA_GAS_BUDGET_HBAR: '20'
});

const keys = z.object({ HAIKU_OWNER_PRIVATE_KEY: z.string().regex(/^(0x)?[0-9a-fA-F]{64}$/) }).parse(process.env);
const hex = (k: string) => (k.startsWith('0x') ? k : `0x${k}`) as Hex;

const AUCTION_FLOOR_USD = '1'; // decision.auctionFloorUsd; with 10 shares the floor is 0.10 per share
const SUPPLY_SHARES = 10n;
const BIDS = [
  { who: 'owner', amount: 3_000_000n, maxMicro: 600_000n },
  { who: 'trustee', amount: 1_500_000n, maxMicro: 300_000n }
] as const;
const DUST = 500_000n; // 0.5 tUSD, below MinBidHook.minBidAmount 1e6
const DUST_GAS = 500_000n;

const pub = hederaPublic as unknown as Pub;
// Same construction as auction.ts clients('hedera').
const wallets = {
  trustee: createWalletClient({ account: trusteeEvmAccount, chain: hederaTestnet, transport: http(env.HEDERA_RPC_URL) }) as unknown as Wallet,
  owner: createWalletClient({ account: privateKeyToAccount(hex(keys.HAIKU_OWNER_PRIVATE_KEY)), chain: hederaTestnet, transport: http(env.HEDERA_RPC_URL) }) as unknown as Wallet
};
type Who = keyof typeof wallets;
const permit2Abi = parseAbi(['function approve(address token, address spender, uint160 amount, uint48 expiration)']);

const cfg = ccaConfig();
if (!cfg.ok) throw new Error(cfg.reason);
if (cfg.profile.chain !== 'hedera' || !cfg.currency) throw new Error('ccaConfig did not resolve the Hedera profile');
const profile = cfg.profile;
const currencyAddr = cfg.currency.address;

const balances = async () => {
  const out: Record<string, { address: Address; hbarWei: bigint; tusd: bigint }> = {};
  for (const [who, w] of Object.entries(wallets)) {
    const a = w.account.address;
    const [hbarWei, tusd] = await Promise.all([
      pub.getBalance({ address: a }),
      pub.readContract({ address: currencyAddr, abi: erc20Abi, functionName: 'balanceOf', args: [a] })
    ]);
    out[who] = { address: a, hbarWei, tusd };
  }
  return out;
};
const hbar = (wei: bigint) => (Number(wei / 10n ** 10n) / 1e8).toFixed(4);

const before = await balances();
for (const [who, b] of Object.entries(before)) console.log(`${who} ${b.address} HBAR ${hbar(b.hbarWei)} tUSD ${fmtUsdc(b.tusd)}`);
if (process.argv.includes('--preflight')) process.exit(0);

const OUT = `${import.meta.dir}/out/cca-hedera-smoke.json`;
type TxRow = { label: string; from: Who; hash: Hex; status: 'success' | 'reverted' };
const resumeAt = process.argv.indexOf('--resume');
const resume = resumeAt > 0
  ? {
      prev: (await Bun.file(OUT).json()) as Record<string, unknown> & { txs: TxRow[]; spent: Record<string, { hbar: string; tusdDelta: string }> },
      recovery: (await Bun.file(process.argv[resumeAt + 1]!).json()) as { txs: TxRow[] } & Record<string, unknown>
    }
  : null;
if (resume && (resume.prev.ok !== false || !resume.prev.auction)) throw new Error('--resume needs a failed run with a live auction in the out file');

const caseId = resume ? (resume.prev.caseId as string) : `hsmoke${Date.now().toString(36)}`;
const txs: TxRow[] = resume ? [...resume.recovery.txs] : [];
const rec = (label: string, from: Who, hashes: (Hex | undefined)[]) => {
  for (const h of hashes) if (h && h !== '0x') txs.push({ label, from, hash: h, status: 'success' });
};
let stage = 'config';
const { failure: firstFailure, spent: firstSpent, txs: firstTxs, ...prevOut } = (resume?.prev ?? {}) as Record<string, unknown>;
const out: Record<string, unknown> = resume ? { ...prevOut, firstFailure, recovery: { ...resume.recovery, txs: undefined } } : {
  network: 'hedera-testnet',
  chainId: profile.chainId,
  ranAt: new Date().toISOString(),
  caseId,
  path: 'backend/src/modules/settlement cca.ts (createAuction, placeBid, readAuction, checkpoint, settleAuction) + cca-chain.ts ccaConfig/hederaProfile',
  env: Object.fromEntries(Object.entries(process.env).filter(([k]) => k.startsWith('CCA_'))),
  trustee: before.trustee!.address,
  bidders: { owner: before.owner!.address, trustee: before.trustee!.address }
};

const waitFor = async (block: bigint) => {
  for (;;) {
    const head = await pub.getBlockNumber();
    if (head >= block) return head;
    console.log(`  head ${head}, waiting for ${block} (${block - head} blocks)`);
    await Bun.sleep(Math.min(Number(block - head) * 2_000, 20_000));
  }
};

try {
  // auction.ts hederaMarket: resolve currency on chain, gas budget check, decimals-aware floor and tick.
  stage = 'market';
  const [decimals, symbol] = await Promise.all([
    pub.readContract({ address: currencyAddr, abi: erc20Abi, functionName: 'decimals' }),
    pub.readContract({ address: currencyAddr, abi: erc20Abi, functionName: 'symbol' })
  ]);
  assertDecimals(decimals);
  const cur: CcaCurrency = { address: currencyAddr, kind: cfg.currency.kind, decimals, symbol };
  if (!resume && profile.gasBudgetWei !== null && before.trustee!.hbarWei < profile.gasBudgetWei)
    throw new Error(`trustee holds ${hbar(before.trustee!.hbarWei)} HBAR, below the CCA gas budget 20 HBAR`);
  if (!resume) for (const b of BIDS) if (before[b.who]!.tusd < b.amount) throw new Error(`${b.who} holds ${fmtUsdc(before[b.who]!.tusd)} ${symbol}, needs ${fmtUsdc(b.amount)}`);
  const floorMicroPerShare = floorPerShareMicro(AUCTION_FLOOR_USD, SUPPLY_SHARES);
  const durationBlocks = minutesToBlocks(cfg.durationMinutes, profile);
  const market: ChainMarket = {
    currency: currencyAddr,
    floorAtomicPerShare: fromUsdMicro(floorMicroPerShare, cur),
    tick: tickFor(decimals),
    startDelayBlocks: profile.startDelayBlocks,
    startSafetyBlocks: profile.startSafetyBlocks,
    validationHook: cfg.validationHook,
    minBidMicro: cfg.minBidMicro,
    decimals
  };
  Object.assign(out, { currency: { ...cur, label: cur.kind === 'TEST' ? testCurrencyLabel(symbol) : null }, durationBlocks: durationBlocks.toString() });
  console.log(`case ${caseId} currency ${symbol} (${decimals} dp, ${cur.kind}) duration ${durationBlocks} blocks hook ${market.validationHook}`);

  stage = 'createAuction';
  let progress: CreateProgress = {
    supply: (SUPPLY_SHARES * SHARE_UNIT).toString(),
    durationBlocks: durationBlocks.toString(),
    floorMicroPerShare: floorMicroPerShare.toString()
  };
  const created = resume
    ? (resume.prev as unknown as Awaited<ReturnType<typeof createAuction>>)
    : await createAuction(pub, wallets.trustee, {
        name: 'Agent smoke Successor Shares',
        caseIdHex: caseIdToBytes32(caseId),
        progress,
        save: async (p) => {
          progress = p;
        },
        market
      });
  if (resume) console.log(`resuming ${created.auction}, ends at ${created.endBlock}`);
  else {
    rec('deploy SuccessorShares', 'trustee', [created.sharesTx]);
    rec('factory.create', 'trustee', [created.createTx]);
    rec('fund auction', 'trustee', [created.fundTx]);
    rec('onTokensReceived', 'trustee', [created.armTx]);
    Object.assign(out, {
      shares: created.shares,
      auction: created.auction,
      startBlock: created.startBlock,
      endBlock: created.endBlock,
      floorQ96: created.floorQ96,
      requiredRaisedAtomic: created.requiredRaisedMicro,
      validationHook: created.validationHook,
      created: { docket: chainDocketFields(profile, cur, created.auction), floorUsdPerShare: fmtUsdc(q96ToUsdMicro(BigInt(created.floorQ96), cur)) }
    });
    console.log('created', { shares: created.shares, auction: created.auction, startBlock: created.startBlock, endBlock: created.endBlock });
  }

  if (!resume) {
    stage = 'wait start';
    await waitFor(BigInt(created.startBlock) + 1n);

    const bids: Record<string, unknown>[] = [];
    for (const b of BIDS) {
      stage = `placeBid ${b.who}`;
      const r = await placeBid(pub, wallets[b.who], created.auction, b.amount, b.maxMicro, { currency: currencyAddr, tick: market.tick });
      rec(`bid ${b.who} (approve/permit2/submitBid)`, b.who, r.hashes);
      bids.push({ who: b.who, owner: wallets[b.who].account.address, bidId: r.bidId.toString(), amountAtomic: b.amount.toString(), maxMicroPerShare: b.maxMicro.toString(), hashes: r.hashes });
      console.log(`bid ${b.who} id ${r.bidId} ${r.bidTx}`);
    }
    out.bids = bids;

    // Dust: placeBid refuses client-side; the hook must also refuse on chain. Permit2 pulls before the hook runs
    // (CCA submitBid), so give the auction an allowance first or the revert would come from Permit2, not the hook.
    stage = 'dust';
    const dust: Record<string, unknown> = { amountAtomic: DUST.toString() };
    await placeBid(pub, wallets.owner, created.auction, DUST, 600_000n, { currency: currencyAddr, tick: market.tick }).then(
      () => {
        throw new Error('placeBid accepted a dust bid');
      },
      (e: unknown) => {
        dust.placeBidGuard = (e as Error).message;
      }
    );
    const exp = Number((await pub.getBlock()).timestamp) + 3600;
    const ap = await send(pub, wallets.owner, { to: CCA.permit2, abi: permit2Abi, functionName: 'approve', args: [currencyAddr, created.auction, DUST, exp] });
    rec('dust permit2 approve', 'owner', [ap.hash]);
    const floorQ = BigInt(created.floorQ96);
    const dustArgs = [atomicToQ96(600_000n, market.tick), DUST, wallets.owner.account.address, floorQ, '0x'] as const;
    try {
      await send(pub, wallets.owner, { to: created.auction, abi: auctionAbi, functionName: 'submitBid', args: dustArgs });
      throw new Error('dust submitBid simulated successfully');
    } catch (e) {
      if (!(e instanceof TxRevert)) throw e;
      dust.simulatedRevert = e.errorName;
    }
    const sim = await pub
      .simulateContract({ account: wallets.owner.account, address: created.auction, abi: [...auctionAbi, ...minBidHookAbi] as Abi, functionName: 'submitBid', args: dustArgs })
      .catch((e: unknown) => e);
    dust.simulatedRevertDetail = revertReason(sim);
    // Land it anyway (fixed gas, no simulation) so HashScan shows the hook's CONTRACT_REVERT_EXECUTED.
    const dustHash = await wallets.owner.writeContract({
      address: created.auction,
      abi: auctionAbi,
      functionName: 'submitBid',
      args: dustArgs,
      gas: DUST_GAS,
      chain: hederaTestnet,
      account: wallets.owner.account
    });
    const dustRc = await pub.waitForTransactionReceipt({ hash: dustHash, timeout: 180_000 });
    if (dustRc.status !== 'reverted') throw new Error(`dust bid did not revert: ${dustHash}`);
    txs.push({ label: 'dust submitBid (expected revert)', from: 'owner', hash: dustHash, status: 'reverted' });
    dust.tx = dustHash;
    out.dust = dust;
    console.log('dust rejected', dust);

    // Worker LIVE tick: checkpoint when new bids arrived, then read the lens.
    stage = 'checkpoint';
    const live0 = await readAuction(pub, created.auction);
    if (live0.bids !== BigInt(BIDS.length)) throw new Error(`expected ${BIDS.length} bids, lens sees ${live0.bids}`);
    const cp = await checkpoint(pub, wallets.trustee, created.auction);
    rec('live checkpoint', 'trustee', [cp.hash]);
    const live = await readAuction(pub, created.auction);
    out.live = {
      head: live.head.toString(),
      priceUsdPerShare: fmtUsdc(q96ToUsdMicro(live.clearingPriceQ96, cur, 'ceil')),
      raisedUsd: fmtUsdc(toUsdMicro(live.currencyRaised, cur)),
      bids: live.bids.toString()
    };
    console.log('live', out.live);
  }

  stage = 'wait end';
  await waitFor(BigInt(created.endBlock));

  stage = 'settleAuction';
  let settle: SettleProgress = {};
  let done = settle;
  for (let i = 0; i < 5 && !done.done; i++) {
    done = await settleAuction(pub, wallets.trustee, {
      auction: created.auction,
      progress: settle,
      save: async (p) => {
        settle = p;
      }
    });
  }
  if (!done.done) throw new Error('settle did not finish in 5 passes');
  rec('final checkpoint', 'trustee', [done.finalCheckpointTx]);
  rec('sweepCurrency', 'trustee', [done.sweepCurrencyTx]);
  rec('sweepUnsoldTokens', 'trustee', [done.sweepTokensTx]);
  for (const [id, h] of Object.entries(done.exits ?? {})) rec(`exit bid ${id}`, 'trustee', [h]);
  for (const h of new Set(Object.values(done.claims ?? {}))) rec('claimTokensBatch', 'trustee', [h]);

  // tickAuction SETTLED, hedera branch: swept atomic units to micro-USD.
  const proceedsAtomic = done.graduated ? (done.proceedsMicro ?? '0') : '0';
  const winnerShares = done.winner
    ? await pub.readContract({ address: created.shares, abi: erc20Abi, functionName: 'balanceOf', args: [done.winner] })
    : 0n;
  out.settled = {
    graduated: !!done.graduated,
    winner: done.winner ?? null,
    winnerTokens: done.winnerTokens,
    winnerSharesBalance: winnerShares.toString(),
    largest: done.largest,
    noWinnerReason: done.noWinnerReason ?? null,
    finalPriceUsdPerShare: fmtUsdc(q96ToUsdMicro(BigInt(done.finalPriceQ96 ?? '0'), cur, 'ceil')),
    proceedsAtomic,
    proceedsMicroUsd: toUsdMicro(BigInt(proceedsAtomic), cur).toString(),
    proceedsUsd: fmtUsdc(toUsdMicro(BigInt(proceedsAtomic), cur)),
    fills: done.fills,
    bidCount: done.bidCount,
    gasUsed: done.gasUsed,
    docket: chainDocketFields(profile, cur)
  };
  out.ok = true;
  console.log('settled', out.settled);
} catch (e) {
  out.ok = false;
  out.failure = { stage, error: e instanceof TxRevert ? `${e.functionName}: ${e.errorName}` : revertReason(e), detail: (e as Error).message };
  console.error(`FAILED at ${stage}:`, (e as Error).message);
}

const after = await balances();
// Recovery txs ran between the two processes, so their gas comes from receipts.
const recoveryWei: Record<string, bigint> = {};
for (const t of resume?.recovery.txs ?? []) {
  const rc = await pub.getTransactionReceipt({ hash: t.hash });
  recoveryWei[t.from] = (recoveryWei[t.from] ?? 0n) + rc.gasUsed * rc.effectiveGasPrice;
}
// Resumed runs add this process's spend to the first run's.
const atomic = (s: string) => BigInt(s.replace('.', '').replace(/^(-?)0+(?=\d)/, '$1'));
out.spent = Object.fromEntries(
  Object.entries(before).map(([who, b]) => {
    const p = (firstSpent as Record<string, { hbar: string; tusdDelta: string }> | undefined)?.[who];
    const hb = Number(hbar(b.hbarWei - after[who]!.hbarWei + (recoveryWei[who] ?? 0n))) + (p ? Number(p.hbar) : 0);
    const tu = after[who]!.tusd - b.tusd + (p ? atomic(p.tusdDelta) : 0n);
    return [who, { hbar: hb.toFixed(4), tusdDelta: tu < 0n ? `-${fmtUsdc(-tu)}` : fmtUsdc(tu) }];
  })
);
const linked: unknown[] = [...((firstTxs as unknown[] | undefined) ?? [])];
for (const t of txs) {
  const m = await mirrorTx(t.hash).catch(() => null);
  linked.push({ ...t, hederaTxId: m?.transactionId ?? null, hashscan: m ? hashscan(m.timestamp) : null, mirror: profile.explorer.tx(t.hash) });
}
out.txs = linked;
if (out.auction) out.auctionUrl = profile.explorer.address(out.auction as string);
await Bun.write(OUT, `${JSON.stringify(out, (_k, v) => (typeof v === 'bigint' ? v.toString() : v), 2)}\n`);
console.log(JSON.stringify({ ok: out.ok, failure: out.failure, settled: out.settled, spent: out.spent }, null, 2));
process.exit(out.ok ? 0 : 1);
