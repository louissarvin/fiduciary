import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { createPublicClient, createWalletClient, encodeFunctionData, erc20Abi, http, parseAbi, type Address, type Hex } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { sepolia } from 'viem/chains';
import {
  auctionAbi,
  createAuction,
  exitHintsFor,
  MAX_EXIT_TICKS,
  placeBid,
  send,
  settleAuction,
  TxRevert,
  type CreateProgress,
  type Pub,
  type SettleNote,
  type SettleProgress,
  type Wallet
} from './cca.ts';
import { CCA, SHARE_UNIT, START_DELAY_BLOCKS, TICK, caseIdToBytes32 } from './cca-params.ts';
import deployedHook from '../../../scripts/out/min-bid-hook.json' with { type: 'json' };

// Real CCA v2.1.0 on a local anvil fork of Sepolia; nothing is broadcast. Run with FORK_RPC_URL set
// (e.g. https://ethereum-sepolia-rpc.publicnode.com; forks the head, so no archive access is needed).
// Ports the audit PoC (claim race, dust bid).

const RPC = process.env.FORK_RPC_URL;
const PORT = 18_545;
const URL = `http://127.0.0.1:${PORT}`;

const pub = createPublicClient({ chain: sepolia, transport: http(URL, { timeout: 180_000 }), pollingInterval: 50 }) as unknown as Pub;
const wallet = (k: Hex) => createWalletClient({ account: privateKeyToAccount(k), chain: sepolia, transport: http(URL, { timeout: 180_000 }), pollingInterval: 50 }) as unknown as Wallet;
const rpc = (method: string, params: unknown[]) => (pub as unknown as { request: (a: { method: string; params: unknown[] }) => Promise<unknown> }).request({ method, params });
const mine = (n: number) => rpc('anvil_mine', [`0x${n.toString(16)}`]);
const usdc = (a: Address) => pub.readContract({ address: CCA.usdc, abi: erc20Abi, functionName: 'balanceOf', args: [a] });

let anvil: ReturnType<typeof Bun.spawn> | null = null;
// New auctions require a verified hook; every test runs with the deployed Sepolia MinBidHook unless it says otherwise.
const hookSrc = { CCA_VALIDATION_HOOK: deployedHook.address, CCA_MIN_BID_MICRO: deployedHook.minBidAmountMicroUsdc };
// anvil dev keys 0, 3, 4 and 5.
const trustee = wallet('0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80');
const alice = wallet('0x7c852118294e51e653712a81e05800f419141751be58f605c371e15141b007a6');
const mallory = wallet('0x47e179ec197488593b187f80a00eb0da91f1b9d0b13f8733639f19c30a34926a');
// Gets blacklisted on USDC (refunds to it revert, like a dissociated HTS receiver); never reused across tests.
const eve = wallet('0x8b3a350cf5c34c9194ca85829a2df0ec3153be0318b5e2d3348e872092edffba');
const usdcAdmin = parseAbi(['function blacklister() view returns (address)', 'function blacklist(address)', 'function unBlacklist(address)']);

async function setBlacklisted(who: Address, on: boolean) {
  const admin = await pub.readContract({ address: CCA.usdc, abi: usdcAdmin, functionName: 'blacklister' });
  await rpc('anvil_impersonateAccount', [admin]);
  await rpc('anvil_setBalance', [admin, '0x56BC75E2D63100000']);
  const data = encodeFunctionData({ abi: usdcAdmin, functionName: on ? 'blacklist' : 'unBlacklist', args: [who] });
  const hash = (await rpc('eth_sendTransaction', [{ from: admin, to: CCA.usdc, data }])) as Hex;
  await pub.waitForTransactionReceipt({ hash });
  await rpc('anvil_stopImpersonatingAccount', [admin]);
}

/** Worker-like ticks: a throwing tick keeps what it persisted and the next one resumes. */
async function settleTicks(auction: Address, rounds = 10) {
  let progress: SettleProgress = {};
  const notes: SettleNote[] = [];
  let throws = 0;
  for (let i = 0; i < rounds && !progress.done; i++) {
    await settleAuction(pub, trustee, {
      auction,
      progress,
      budget: { txs: 8, reads: 250 },
      save: async (x) => void (progress = x),
      notify: async (n) => void notes.push(n)
    }).catch(() => throws++);
  }
  return { p: progress, notes, throws };
}

async function newAuction(tag: string) {
  let saved: CreateProgress | null = null;
  const done = await createAuction(pub, trustee, {
    name: 'X Successor Shares',
    caseIdHex: caseIdToBytes32(tag),
    progress: { supply: (100n * SHARE_UNIT).toString(), durationBlocks: '60', floorMicroPerShare: '500000' },
    save: async (p) => void (saved = p),
    hookSrc
  });
  expect(saved).not.toBeNull();
  await mine(6);
  return done;
}

async function settleAll(auction: Address, budget: { txs: number; reads: number }) {
  let progress: SettleProgress = {};
  let rounds = 0;
  for (; rounds < 50; rounds++) {
    const p = await settleAuction(pub, trustee, { auction, progress, budget, save: async (x) => void (progress = x) });
    progress = p;
    if (p.done) break;
  }
  return { p: progress, rounds: rounds + 1 };
}

describe.skipIf(!RPC)('CCA settlement on a Sepolia fork', () => {
  beforeAll(async () => {
    // Interval mining: with automine the receipt poller can miss the only block a tx lands in.
    anvil = Bun.spawn(['anvil', '--fork-url', RPC!, '--port', String(PORT), '--block-time', '1', '--silent'], { stdout: 'ignore', stderr: 'ignore' });
    for (let i = 0; i < 100; i++) {
      try {
        await pub.getBlockNumber();
        break;
      } catch {
        await Bun.sleep(200);
      }
    }
    for (const w of [alice, mallory, eve]) {
      await rpc('anvil_setBalance', [w.account.address, '0x56BC75E2D63100000']);
      await rpc('anvil_dealERC20', [w.account.address, CCA.usdc, '0x' + (100_000_000n).toString(16)]);
    }
  }, 120_000);
  afterAll(() => {
    anvil?.kill();
  });

  test('a market factory (Hedera HTS USDC path) derives, creates and persists through that factory', async () => {
    // Same bytecode at another address stands in for the auto-associating Hedera factory.
    const alt: Address = '0x00000000000000000000000000000000000fac70';
    await rpc('anvil_setCode', [alt, await pub.getCode({ address: CCA.factory })]);
    let saved: CreateProgress | null = null;
    const done = await createAuction(pub, trustee, {
      name: 'F Successor Shares',
      caseIdHex: caseIdToBytes32('poc-alt-factory'),
      progress: { supply: (100n * SHARE_UNIT).toString(), durationBlocks: '60', floorMicroPerShare: '500000' },
      save: async (p) => void (saved = p),
      market: {
        currency: CCA.usdc,
        floorAtomicPerShare: 500_000n,
        tick: TICK,
        startDelayBlocks: START_DELAY_BLOCKS,
        startSafetyBlocks: 3n,
        validationHook: deployedHook.address as Address,
        minBidMicro: BigInt(deployedHook.minBidAmountMicroUsdc),
        decimals: 6,
        factory: alt
      }
    });
    expect(saved!.factory).toBe(alt);
    const viaAlt = await pub.readContract({
      address: alt,
      abi: parseAbi(['function getAddress(address,uint256,bytes,bytes32,address) view returns (address)']),
      functionName: 'getAddress',
      args: [done.shares, 100n * SHARE_UNIT, done.configData!, caseIdToBytes32('poc-alt-factory'), trustee.account.address]
    });
    expect(done.auction).toBe(viaAlt);
    expect(await pub.getCode({ address: done.auction })).not.toBe('0x');
    expect(done.createTx).not.toBe('0x');
    expect(await pub.readContract({ address: done.shares, abi: erc20Abi, functionName: 'balanceOf', args: [done.auction] })).toBe(100n * SHARE_UNIT);
  }, 120_000);

  test('refuses to create a new auction without a hook', async () => {
    const err = await createAuction(pub, trustee, {
      name: 'N Successor Shares',
      caseIdHex: caseIdToBytes32('poc-no-hook'),
      progress: { supply: (100n * SHARE_UNIT).toString(), durationBlocks: '60', floorMicroPerShare: '500000' },
      save: async () => undefined,
      hookSrc: { CCA_MIN_BID_MICRO: deployedHook.minBidAmountMicroUsdc }
    }).catch((e: unknown) => e);
    expect((err as Error).message).toContain('CCA_VALIDATION_HOOK is required');
  }, 120_000);

  test('a rival claiming the leader\'s bid first cannot steal the identity', async () => {
    const { auction } = await newAuction('poc-claim-race');
    await placeBid(pub, mallory, auction, 40_000_000n, 1_900_000n);
    const { bidId: aliceBid } = await placeBid(pub, alice, auction, 60_000_000n, 2_000_000n);
    const end = await pub.readContract({ address: auction, abi: auctionAbi, functionName: 'endBlock' });
    await mine(Number(end - (await pub.getBlockNumber())) + 1);

    // Mallory exits and claims Alice's bid, zeroing bids(aliceBid).tokensFilled before the trustee settles.
    await send(pub, mallory, { to: auction, abi: auctionAbi, functionName: 'checkpoint' });
    const h = await exitHintsFor(pub, auction, aliceBid);
    if (h) await send(pub, mallory, { to: auction, abi: auctionAbi, functionName: 'exitPartiallyFilledBid', args: [aliceBid, h.lastFull, h.outbid] });
    else await send(pub, mallory, { to: auction, abi: auctionAbi, functionName: 'exitBid', args: [aliceBid] });
    await send(pub, mallory, { to: auction, abi: auctionAbi, functionName: 'claimTokens', args: [aliceBid] });

    // Tiny budget forces the settle across several ticks.
    const { p, rounds } = await settleAll(auction, { txs: 1, reads: 1 });
    expect(rounds).toBeGreaterThan(2);
    expect(p.graduated).toBe(true);
    expect(p.winner?.toLowerCase()).toBe(alice.account.address.toLowerCase());
    const shares = await pub.readContract({ address: auction, abi: parseAbi(['function token() view returns (address)']), functionName: 'token' });
    const aliceShares = await pub.readContract({ address: shares, abi: erc20Abi, functionName: 'balanceOf', args: [alice.account.address] });
    expect(BigInt(p.winnerTokens!)).toBe(aliceShares);
    expect(aliceShares * 2n).toBeGreaterThan(100n * SHARE_UNIT);
    expect(BigInt(p.proceedsMicro!)).toBeGreaterThan(50_000_000n - 1n);

    // Sweeping twice decodes CannotSweepTokens instead of matching every revert message.
    const err = await send(pub, trustee, { to: auction, abi: auctionAbi, functionName: 'sweepUnsoldTokens' }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(TxRevert);
    expect((err as TxRevert).errorName).toBe('CannotSweepTokens');
  }, 240_000);

  test('a dust bid below the required raise does not graduate: no winner, refund, shares back', async () => {
    const { auction, shares } = await newAuction('poc-dust');
    const before = await usdc(mallory.account.address);
    await placeBid(pub, mallory, auction, 1_000_000n, 600_000n);
    const end = await pub.readContract({ address: auction, abi: auctionAbi, functionName: 'endBlock' });
    await mine(Number(end - (await pub.getBlockNumber())) + 1);

    const { p } = await settleAll(auction, { txs: 8, reads: 250 });
    expect(p.graduated).toBe(false);
    expect(p.winner).toBeNull();
    expect(p.noWinnerReason).toContain('required raise');
    expect(p.proceedsMicro).toBe('0');
    expect(await usdc(mallory.account.address)).toBe(before);
    const back = await pub.readContract({ address: shares, abi: erc20Abi, functionName: 'balanceOf', args: [trustee.account.address] });
    expect(back).toBe(100n * SHARE_UNIT);
  }, 240_000);

  test('MinBidHook from env: dust bids revert on chain, normal bids pass', async () => {
    const hook = deployedHook.address as Address;
    const err = await createAuction(pub, trustee, {
      name: 'H Successor Shares',
      caseIdHex: caseIdToBytes32('poc-hook-mismatch'),
      progress: { supply: (100n * SHARE_UNIT).toString(), durationBlocks: '60', floorMicroPerShare: '500000' },
      save: async () => undefined,
      hookSrc: { ...hookSrc, CCA_MIN_BID_MICRO: '2000000' }
    }).catch((e: unknown) => e);
    expect((err as Error).message).toContain('!= CCA_MIN_BID_MICRO');

    const done = await newAuction('poc-hook');
    expect(done.validationHook).toBe(hook);
    const wired = await pub.readContract({ address: done.auction, abi: auctionAbi, functionName: 'validationHook' });
    expect(wired.toLowerCase()).toBe(hook.toLowerCase());

    // Client-side pre-check, then the on-chain hook for a bidder that skips it.
    expect(placeBid(pub, mallory, done.auction, 999_999n, 600_000n)).rejects.toThrow('below the auction minimum');
    const permit2 = parseAbi(['function approve(address token, address spender, uint160 amount, uint48 expiration)']);
    await send(pub, mallory, { to: CCA.usdc, abi: erc20Abi, functionName: 'approve', args: [CCA.permit2, 10n ** 12n] });
    const exp = Number((await pub.getBlock()).timestamp) + 3600;
    await send(pub, mallory, { to: CCA.permit2, abi: permit2, functionName: 'approve', args: [CCA.usdc, done.auction, 10n ** 12n, exp] });
    const floor = BigInt(done.floorQ96);
    const dust = await send(pub, mallory, {
      to: done.auction,
      abi: auctionAbi,
      functionName: 'submitBid',
      args: [floor + TICK * 1000n, 1n, mallory.account.address, floor, '0x']
    }).catch((e: unknown) => e);
    expect(dust).toBeInstanceOf(TxRevert);
    expect((dust as TxRevert).errorName).toBe('ValidationHookCallFailed');

    const { bidId } = await placeBid(pub, alice, done.auction, 5_000_000n, 600_000n);
    const bid = await pub.readContract({ address: done.auction, abi: auctionAbi, functionName: 'bids', args: [bidId] });
    expect(bid.owner).toBe(alice.account.address);
  }, 240_000);

  test('a create resumed after its startBlock passed rebuilds the params', async () => {
    let saved: CreateProgress = { supply: (100n * SHARE_UNIT).toString(), durationBlocks: '60', floorMicroPerShare: '500000' };
    const x = { name: 'Y Successor Shares', caseIdHex: caseIdToBytes32('poc-stale') };
    // Crash right after the params are derived, before the factory create.
    await createAuction(pub, trustee, {
      ...x,
      progress: saved,
      save: async (p) => {
        saved = p;
        if (p.configData) throw new Error('crash');
      },
      hookSrc
    }).catch(() => undefined);
    const stale = BigInt(saved.startBlock!);
    await mine(10);
    const resumedAt = await pub.getBlockNumber();
    expect(resumedAt).toBeGreaterThanOrEqual(stale);
    const done = await createAuction(pub, trustee, { ...x, progress: saved, save: async (p) => void (saved = p), hookSrc });
    expect(BigInt(done.startBlock)).toBeGreaterThanOrEqual(resumedAt + START_DELAY_BLOCKS);
    expect(BigInt(done.requiredRaisedMicro!)).toBe(49_999_999n);
  }, 120_000);
  test('a failed auction defers a refund that reverts instead of freezing the settle', async () => {
    const { auction } = await newAuction('poc-defer-refund');
    const { bidId } = await placeBid(pub, eve, auction, 1_000_000n, 600_000n);
    const end = await pub.readContract({ address: auction, abi: auctionAbi, functionName: 'endBlock' });
    await mine(Number(end - (await pub.getBlockNumber())) + 1);
    await setBlacklisted(eve.account.address, true);
    try {
      const { p, notes, throws } = await settleTicks(auction);
      expect(throws).toBe(0);
      expect(p.done).toBe(true);
      expect(p.graduated).toBe(false);
      expect(p.winner).toBeNull();
      expect(p.deferred?.[bidId.toString()]?.owner).toBe(eve.account.address);
      expect(p.blocked).toBeUndefined();
      expect(notes).toEqual([expect.objectContaining({ event: 'CCA_EXIT_DEFERRED', bidId: bidId.toString(), refundOnly: true })]);
    } finally {
      await setBlacklisted(eve.account.address, false);
    }
  }, 240_000);

  test('a graduated bid whose exit reverts is retried, then deferred without changing the majority winner', async () => {
    // Earlier tests spent most of alice's USDC.
    await rpc('anvil_dealERC20', [alice.account.address, CCA.usdc, '0x' + (100_000_000n).toString(16)]);
    const { auction } = await newAuction('poc-defer-filled');
    const { bidId } = await placeBid(pub, eve, auction, 10_000_000n, 600_000n);
    await placeBid(pub, alice, auction, 60_000_000n, 2_000_000n);
    const end = await pub.readContract({ address: auction, abi: auctionAbi, functionName: 'endBlock' });
    await mine(Number(end - (await pub.getBlockNumber())) + 1);
    await setBlacklisted(eve.account.address, true);
    try {
      const { p, notes, throws } = await settleTicks(auction);
      expect(throws).toBe(MAX_EXIT_TICKS - 1);
      expect(p.exitFailures?.[bidId.toString()]).toBe(MAX_EXIT_TICKS);
      expect(p.done).toBe(true);
      expect(p.graduated).toBe(true);
      expect(p.winner?.toLowerCase()).toBe(alice.account.address.toLowerCase());
      expect(p.deferred?.[bidId.toString()]?.owner).toBe(eve.account.address);
      expect(p.blocked).toBeUndefined();
      expect(notes).toEqual([expect.objectContaining({ event: 'CCA_EXIT_DEFERRED', bidId: bidId.toString(), refundOnly: false })]);
    } finally {
      await setBlacklisted(eve.account.address, false);
    }
  }, 300_000);
});
