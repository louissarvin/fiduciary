import { createWalletClient, erc20Abi, http, type Address } from 'viem';
import { env } from '../../config/main-config.ts';
import { prisma, Prisma } from '../../lib/prisma.ts';
import { hederaPublic, hederaTestnet, sepoliaPublic, trusteeEvmAccount, trusteeSepolia } from '../../lib/evm/clients.ts';
import { HttpError } from '../../utils/errorHandler.ts';
import { docket } from '../chapter/docket.ts';
import { withLock, errMsg, type Log } from '../chapter/lock.ts';
import { trail } from '../../lib/hedera/auditTrail.ts';
import { mirror } from '../../lib/hedera/mirror.ts';
import { checkpoint, createAuction, readAuction, settleAuction, type ChainMarket, type Pub, type Wallet } from './cca.ts';
import {
  HEDERA_TESTNET_USDC_ID,
  SEPOLIA_USDC,
  assertDecimals,
  ccaConfig,
  chainDocketFields,
  fromUsdMicro,
  hederaFactoryFor,
  htsReadinessProblem,
  minutesToBlocks,
  profileFor,
  q96ToUsdMicro,
  tickFor,
  toUsdMicro,
  type CcaChainName,
  type CcaCurrency
} from './cca-chain.ts';
import { CCA, SHARE_UNIT, ZERO, caseIdToBytes32, floorPerShareMicro, fmtUsdc } from './cca-params.ts';
import { parseAuction, type AuctionState } from './state.ts';

export const MAX_CREATE_ATTEMPTS = 3;
const sepolia = { pub: sepoliaPublic as unknown as Pub, wallet: trusteeSepolia as unknown as Wallet };
let hedera: typeof sepolia | null = null;

/** Trustee clients for the auction's chain; Hedera's wallet is built on first use. */
function clients(chain: CcaChainName | undefined) {
  if (chain !== 'hedera') return sepolia;
  hedera ??= {
    pub: hederaPublic as unknown as Pub,
    wallet: createWalletClient({ account: trusteeEvmAccount, chain: hederaTestnet, transport: http(env.HEDERA_RPC_URL) }) as unknown as Wallet
  };
  return hedera;
}

const save = (caseId: string, s: AuctionState) =>
  prisma.case.update({ where: { id: caseId }, data: { auction: s as unknown as Prisma.InputJsonValue } });

/** The auction's currency; Sepolia rows carry none and are USDC. Null for a Hedera row whose create has not resolved it yet. */
export function resolvedCurrency(s: AuctionState): CcaCurrency | null {
  if (s.chain !== 'hedera') return SEPOLIA_USDC;
  const c = s.currency;
  if (!c || c.decimals === undefined || !c.symbol) return null;
  return { address: c.address as Address, kind: c.kind, decimals: c.decimals, symbol: c.symbol };
}

function currencyOf(s: AuctionState): CcaCurrency {
  const c = resolvedCurrency(s);
  if (!c) throw new Error('hedera auction has no resolved currency');
  return c;
}

/** USD (6 dp string) per whole share; at 6 dp this is exactly the old q96ToMicroUsdc ceil. */
const priceUsd = (q96: string | bigint, c: CcaCurrency) => fmtUsdc(q96ToUsdMicro(BigInt(q96), c, 'ceil'));

function decisionTerms(decision: unknown) {
  const d = (decision ?? {}) as { auctionFloorUsd?: unknown; supply?: unknown };
  if (typeof d.auctionFloorUsd !== 'string') throw new Error('decision has no auctionFloorUsd');
  const supplyShares = BigInt(typeof d.supply === 'string' && /^\d{1,6}$/.test(d.supply) ? d.supply : '100');
  return { supplyShares, floorMicroPerShare: floorPerShareMicro(d.auctionFloorUsd, supplyShares), auctionFloorUsd: d.auctionFloorUsd };
}

/**
 * DECIDED chapter 11 -> AUCTION (phase CREATING). Returns false if another caller already moved it.
 * The chain (CCA_CHAIN) and Hedera currency are pinned into the row here; Sepolia rows stay exactly as before.
 */
export async function openAuction(caseId: string, durationBlocks?: number) {
  const k = await prisma.case.findUnique({ where: { id: caseId } });
  if (!k) throw new HttpError(404, 'NOT_FOUND', 'Case not found');
  if (k.status === 'AUCTION' && parseAuction(k.auction)?.phase === 'CREATING') return true;
  if (k.status !== 'DECIDED' || k.chapter !== '11') throw new HttpError(409, 'NOT_ELIGIBLE', `Case is ${k.status}, chapter ${k.chapter ?? 'none'}`);
  const cfg = ccaConfig(env);
  if (!cfg.ok) throw new HttpError(409, 'CCA_CONFIG', cfg.reason);
  durationBlocks ??= Number(minutesToBlocks(cfg.durationMinutes, cfg.profile));
  const t = decisionTerms(k.decision);
  const chainFields: Partial<AuctionState> =
    cfg.profile.chain === 'hedera' && cfg.currency
      ? {
          chain: 'hedera',
          currency: { address: cfg.currency.address, kind: cfg.currency.kind },
          validationHook: cfg.validationHook,
          minBidMicro: cfg.minBidMicro.toString(),
          gasBudgetHbar: ((cfg.profile.gasBudgetWei ?? 0n) / 10n ** 18n).toString()
        }
      : {};
  const init: AuctionState = {
    ...chainFields,
    phase: 'CREATING',
    attempts: 0,
    durationBlocks: String(durationBlocks),
    create: { supply: (t.supplyShares * SHARE_UNIT).toString(), durationBlocks: String(durationBlocks), floorMicroPerShare: t.floorMicroPerShare.toString() },
    bids: '0',
    checkpointedBids: '0'
  };
  const moved = await prisma.case.updateMany({
    where: { id: caseId, status: 'DECIDED', chapter: '11' },
    data: { status: 'AUCTION', auction: init as unknown as Prisma.InputJsonValue }
  });
  return moved.count === 1;
}

/** Deploys shares and creates the CCA; resumes from saved progress. Null when another runner holds the case. */
export function runCreate(caseId: string, log: Log) {
  return withLock(`settle:${caseId}`, async () => {
    const k = await prisma.case.findUniqueOrThrow({ where: { id: caseId } });
    let s = parseAuction(k.auction);
    if (k.status !== 'AUCTION' || s?.phase !== 'CREATING') return s;
    s = { ...s, attempts: s.attempts + 1 };
    await save(caseId, s);
    const t = decisionTerms(k.decision);
    const { pub, wallet } = clients(s.chain);
    const profile = profileFor(s.chain, s.gasBudgetHbar ? BigInt(s.gasBudgetHbar) : undefined);
    try {
      let market: ChainMarket | undefined;
      if (s.chain === 'hedera') {
        const m = await hederaMarket(pub, wallet, s);
        s = { ...s, currency: m.currency };
        await save(caseId, s);
        market = m.market;
      }
      const cur = currencyOf(s);
      const done = await createAuction(pub, wallet, {
        name: `Agent ${k.agentId} Successor Shares`.slice(0, 48),
        caseIdHex: caseIdToBytes32(caseId),
        progress: s.create,
        save: async (p) => {
          s = { ...s!, create: p, shares: p.shares, auction: p.auction, startBlock: p.startBlock, endBlock: p.endBlock, floorQ96: p.floorQ96 };
          await save(caseId, s);
        },
        market
      });
      s = { ...s, phase: 'LIVE', error: undefined, ...(s.chain === 'hedera' ? { chainGasUsed: done.gasUsed } : { sepoliaGasUsed: done.gasUsed }) };
      await save(caseId, s);
      await prisma.case.update({ where: { id: caseId }, data: { lastError: null } });
      await docket(caseId, 'AUCTION', {
        event: 'CREATED',
        chainId: profile.chainId,
        shares: done.shares,
        auction: done.auction,
        startBlock: done.startBlock,
        endBlock: done.endBlock,
        floorUsdcPerShare: priceUsd(done.floorQ96, cur),
        auctionFloorUsd: t.auctionFloorUsd,
        requiredRaiseUsdc: done.requiredRaisedMicro ? fmtUsdc(toUsdMicro(BigInt(done.requiredRaisedMicro), cur)) : null,
        supply: t.supplyShares.toString(),
        validationHook: done.validationHook ?? null,
        createTx: done.createTx,
        ...chainDocketFields(profile, cur, done.auction)
      });
      log.info({ caseId, auction: done.auction, endBlock: done.endBlock }, 'settlement auction created');
      // AUDIT_TRAIL: record our own on-chain action; fire-and-forget, never blocks or fails this path.
      trail({ actor: 'TRUSTEE', action: 'CCA_CREATE', ref: caseId, txIds: [done.sharesTx, done.createTx, done.fundTx, done.armTx], chain: s.chain ?? 'sepolia' });
      return s;
    } catch (e) {
      await save(caseId, { ...s, error: errMsg(e) });
      await prisma.case.update({ where: { id: caseId }, data: { lastError: `AUCTION create: ${errMsg(e)}` } });
      throw e;
    }
  });
}

/** One auctioneer pass: snapshot and checkpoint while live; settle after endBlock. */
export function tickAuction(caseId: string, log: Log) {
  return withLock(`settle:${caseId}`, async () => {
    const k = await prisma.case.findUniqueOrThrow({ where: { id: caseId } });
    let s = parseAuction(k.auction);
    if (k.status !== 'AUCTION' || !s?.auction || !s.endBlock || (s.phase !== 'LIVE' && s.phase !== 'SETTLING')) return s;
    const auction = s.auction as Address;
    const endBlock = BigInt(s.endBlock);
    const { pub, wallet } = clients(s.chain);
    const profile = profileFor(s.chain);
    const cur = currencyOf(s);

    if (s.phase === 'LIVE') {
      const live = await readAuction(pub, auction);
      s = { ...s, bids: live.bids.toString(), lastPriceQ96: live.clearingPriceQ96.toString() };
      if (live.started && live.head < endBlock) {
        if (live.bids > BigInt(s.checkpointedBids)) {
          // Makes the new price explicit on chain (ClearingPriceUpdated) with a clickable tx.
          const cp = await checkpoint(pub, wallet, auction);
          s = { ...s, checkpointedBids: live.bids.toString(), lastCheckpointTx: cp.hash };
        }
        const last = await prisma.ccaSnapshot.findFirst({ where: { auction }, orderBy: { block: 'desc' } });
        if (!last || last.block < live.head) {
          await prisma.ccaSnapshot.create({
            data: {
              caseId,
              auction,
              block: live.head,
              clearingPriceQ96: live.clearingPriceQ96.toString(),
              priceMicroUsdc: q96ToUsdMicro(live.clearingPriceQ96, cur, 'ceil').toString(),
              raisedMicroUsdc: toUsdMicro(live.currencyRaised, cur).toString(),
              totalCleared: live.totalCleared.toString()
            }
          });
        }
        if (live.bids > 0n && s.lastPriceQ96 !== s.docketedPriceQ96) {
          await docket(caseId, 'AUCTION', {
            event: 'PRICE',
            auction,
            block: live.head.toString(),
            priceUsdcPerShare: priceUsd(live.clearingPriceQ96, cur),
            raisedUsdc: fmtUsdc(toUsdMicro(live.currencyRaised, cur)),
            bids: live.bids.toString(),
            ...chainDocketFields(profile, cur)
          });
          s = { ...s, docketedPriceQ96: s.lastPriceQ96 };
        }
      }
      if (live.head >= endBlock) s = { ...s, phase: 'SETTLING' };
      await save(caseId, s);
      if (s.phase !== 'SETTLING') return s;
    }

    try {
      const done = await settleAuction(pub, wallet, {
        auction,
        progress: s.settle ?? {},
        save: async (p) => {
          s = { ...s!, settle: p };
          await save(caseId, s);
        },
        notify: async (n) => {
          await docket(caseId, 'NOTE', { ...n, auction, ...chainDocketFields(profile, cur) });
          log.warn({ caseId, ...n }, 'settlement auction settle note');
        }
      });
      if (!done.done) {
        // A blocked settle needs an admin (deferred exits could change the winner); keep it visible.
        await prisma.case.update({ where: { id: caseId }, data: { lastError: done.blocked ? `AUCTION settle blocked: ${done.blocked}`.slice(0, 300) : null } });
        log.info({ caseId, cursor: done.cursor, bids: done.bidCount, blocked: done.blocked }, 'settlement auction settle paused, resumes next tick');
        return s;
      }
      s = {
        ...s,
        phase: 'SETTLED',
        winner: done.winner ?? null,
        graduated: !!done.graduated,
        noWinnerReason: done.noWinnerReason ?? null,
        // Settle reports swept currency units; the waterfall takes micro-USD (identical for Sepolia USDC).
        proceedsMicro: done.graduated ? (s.chain === 'hedera' ? toUsdMicro(BigInt(done.proceedsMicro ?? '0'), cur).toString() : (done.proceedsMicro ?? '0')) : '0',
        ...(s.chain === 'hedera' ? { proceedsAtomic: done.graduated ? (done.proceedsMicro ?? '0') : '0' } : {}),
        error: undefined
      };
      await save(caseId, s);
      await prisma.case.update({ where: { id: caseId }, data: { successorEvm: done.winner?.toLowerCase() ?? null, lastError: null } });
      await docket(caseId, 'AUCTION', {
        event: 'SETTLED',
        auction,
        graduated: !!done.graduated,
        winner: done.winner ?? null,
        winnerShares: fmtShares(BigInt(done.winnerTokens ?? '0')),
        noWinnerReason: done.noWinnerReason ?? null,
        largestHolder: done.largest ? { owner: done.largest.owner, shares: fmtShares(BigInt(done.largest.tokens)) } : null,
        finalPriceUsdcPerShare: priceUsd(done.finalPriceQ96 ?? '0', cur),
        proceedsUsdc: fmtUsdc(BigInt(s.proceedsMicro ?? '0')),
        bids: Number(done.bidCount ?? 0),
        sweepCurrencyTx: done.sweepCurrencyTx ?? null,
        sweepTokensTx: done.sweepTokensTx ?? null,
        ...chainDocketFields(profile, cur)
      });
      log.info({ caseId, winner: done.winner, graduated: done.graduated, proceedsMicro: s.proceedsMicro }, 'settlement auction settled');
      // AUDIT_TRAIL: record our own on-chain action; fire-and-forget, never blocks or fails this path.
      trail({ actor: 'TRUSTEE', action: 'CCA_SETTLE', ref: caseId, txIds: [done.finalCheckpointTx, ...Object.values(done.exits ?? {}), ...Object.values(done.claims ?? {})], chain: s.chain ?? 'sepolia' });
      trail({ actor: 'TRUSTEE', action: 'CCA_SWEEP', ref: caseId, txIds: [done.sweepCurrencyTx, done.sweepTokensTx], chain: s.chain ?? 'sepolia' });
      return s;
    } catch (e) {
      await save(caseId, { ...s, error: errMsg(e) });
      await prisma.case.update({ where: { id: caseId }, data: { lastError: `AUCTION settle: ${errMsg(e)}` } });
      throw e;
    }
  });
}

const fmtShares = (wei: bigint) => `${wei / SHARE_UNIT}.${((wei % SHARE_UNIT) / 10n ** 12n).toString().padStart(6, '0')}`;

/**
 * Resolves the pinned Hedera currency on chain (decimals, symbol) and checks the trustee can pay the gas budget
 * before anything is deployed (create alone is ~3.9M gas, ~6.8 HBAR at testnet gas price).
 */
export async function hederaMarket(pub: Pub, wallet: Wallet, s: AuctionState): Promise<{ currency: NonNullable<AuctionState['currency']>; market: ChainMarket }> {
  const c = s.currency;
  if (!c) throw new Error('hedera auction has no currency pinned');
  const address = c.address as Address;
  const [decimals, symbol] =
    c.decimals !== undefined && c.symbol
      ? [c.decimals, c.symbol]
      : await Promise.all([
          pub.readContract({ address, abi: erc20Abi, functionName: 'decimals' }),
          pub.readContract({ address, abi: erc20Abi, functionName: 'symbol' })
        ]);
  assertDecimals(decimals);
  const profile = profileFor('hedera', s.gasBudgetHbar ? BigInt(s.gasBudgetHbar) : undefined);
  if (!s.create.createTx && profile.gasBudgetWei !== null) {
    const bal = await pub.getBalance({ address: wallet.account.address });
    if (bal < profile.gasBudgetWei) throw new Error(`trustee holds ${bal / 10n ** 18n} HBAR on Hedera, below the CCA gas budget ${s.gasBudgetHbar} HBAR`);
  }
  const f = hederaFactoryFor(address);
  if (!f.ok) throw new Error(f.reason);
  if (f.factory && !s.create.createTx) await assertHtsReady(pub, f.factory, wallet.account.address);
  const currency = { address, kind: c.kind, decimals, symbol };
  return {
    currency,
    market: {
      currency: address,
      floorAtomicPerShare: fromUsdMicro(BigInt(s.create.floorMicroPerShare), currency),
      tick: tickFor(decimals),
      startDelayBlocks: profile.startDelayBlocks,
      startSafetyBlocks: profile.startSafetyBlocks,
      ...(f.factory ? { factory: f.factory } : {}),
      validationHook: (s.validationHook as Address | undefined) ?? ZERO,
      // Rows opened before hooks were required carry none; verifyHook then refuses to build.
      minBidMicro: BigInt(s.minBidMicro ?? '0'),
      decimals
    }
  };
}

/** Reads the HTS USDC prerequisites (factory auto-association and bytecode, trustee association) and throws on any gap. */
export async function assertHtsReady(pub: Pub, factory: Address, trustee: Address) {
  type Acct = { max_automatic_token_associations: number };
  const [fAcct, tAcct, rel, mine, canonical] = await Promise.all([
    mirror<Acct>(`/api/v1/accounts/${factory.toLowerCase()}`),
    mirror<Acct>(`/api/v1/accounts/${trustee.toLowerCase()}`),
    mirror<{ tokens: unknown[] }>(`/api/v1/accounts/${trustee.toLowerCase()}/tokens?token.id=${HEDERA_TESTNET_USDC_ID}`),
    pub.getCode({ address: factory }),
    pub.getCode({ address: CCA.factory })
  ]);
  const problem = htsReadinessProblem({
    factoryMaxAutoAssociations: fAcct?.max_automatic_token_associations ?? null,
    factoryRuntimeCanonical: !!mine && mine !== '0x' && mine === canonical,
    trusteeMaxAutoAssociations: tAcct?.max_automatic_token_associations ?? null,
    trusteeAssociated: (rel?.tokens.length ?? 0) > 0
  });
  if (problem) throw new Error(problem);
}
