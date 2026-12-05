// One no-bid CCA with Hedera testnet USDC (HTS 0.0.429274) as currency, through the settlement worker's own calls:
// hederaMarket (factory choice, HTS readiness, hook check) -> createAuction -> settleAuction. Nobody holds testnet USDC,
// so it ends unsold; proves the auction account has -1 auto-associations, a USDC transfer into it simulates OK, and the
// no-bid settle returns the shares. Resumable from the out file.
// Usage: bun scripts/cca-hedera-usdc-auction.ts   (TRUSTEE pays; writes scripts/out/cca-hedera-usdc-auction.json)
import { createWalletClient, erc20Abi, http, type Address, type Hex } from 'viem';
import { env } from '../src/config/main-config.ts';
import { hederaPublic, hederaTestnet, trusteeEvmAccount } from '../src/lib/evm/clients.ts';
import { closeOperators } from '../src/lib/hedera/operators.ts';
import { hederaMarket } from '../src/modules/settlement/auction.ts';
import { createAuction, readAuction, settleAuction, type CreateProgress, type Pub, type SettleProgress, type Wallet } from '../src/modules/settlement/cca.ts';
import { HEDERA_TESTNET_USDC, ccaConfig, minutesToBlocks } from '../src/modules/settlement/cca-chain.ts';
import { SHARE_UNIT, caseIdToBytes32, floorPerShareMicro } from '../src/modules/settlement/cca-params.ts';
import type { AuctionState } from '../src/modules/settlement/state.ts';
import { hashscan, mirrorTx } from './cca-hedera-lib.ts';
import { contractInfo, simulateUsdcIn } from './cca-hedera-usdc-lib.ts';

const OUT = `${import.meta.dir}/out/cca-hedera-usdc-auction.json`;
const SUPPLY_SHARES = 10n;
const AUCTION_FLOOR_USD = '1';
const CANONICAL_AUCTION: Address = '0xC1D45F9b6340CdAf84BC7518D3905a218f7e27C7'; // tUSD smoke auction from the canonical factory

Object.assign(process.env, {
  CCA_CHAIN: 'hedera',
  CCA_DURATION_MINUTES: '3',
  CCA_HEDERA_CURRENCY: HEDERA_TESTNET_USDC,
  CCA_HEDERA_CURRENCY_KIND: 'usd-stable',
  CCA_HEDERA_GAS_BUDGET_HBAR: '12'
});
const cfg = ccaConfig();
if (!cfg.ok || !cfg.currency) throw new Error(cfg.ok ? 'no currency' : cfg.reason);

const pub = hederaPublic as unknown as Pub;
const wallet = createWalletClient({ account: trusteeEvmAccount, chain: hederaTestnet, transport: http(env.HEDERA_RPC_URL) }) as unknown as Wallet;
type Out = {
  caseId: string;
  create?: CreateProgress;
  settle?: SettleProgress;
  txs: { label: string; hash: Hex; hederaTxId: string; hashscan: string }[];
  [k: string]: unknown;
};
const out: Out = (await Bun.file(OUT).exists())
  ? await Bun.file(OUT).json()
  : { network: 'hedera-testnet', caseId: `usdc-proof-${Date.now()}`, ranAt: new Date().toISOString(), txs: [] };
const save = () => Bun.write(OUT, `${JSON.stringify(out, null, 2)}\n`);
const hbar = async () => Number(await pub.getBalance({ address: wallet.account.address })) / 1e18;
const record = async (label: string, hash: Hex | undefined) => {
  if (!hash || hash === '0x' || out.txs.some((t) => t.hash === hash)) return;
  const m = await mirrorTx(hash);
  out.txs.push({ label, hash, hederaTxId: m.transactionId!, hashscan: hashscan(m.timestamp) });
};

try {
  const before = await hbar();
  const durationBlocks = minutesToBlocks(cfg.durationMinutes, cfg.profile);
  const supply = SUPPLY_SHARES * SHARE_UNIT;
  // The same row shape openAuction pins, so hederaMarket runs exactly as in runCreate.
  const row: AuctionState = {
    phase: 'CREATING',
    attempts: 1,
    durationBlocks: durationBlocks.toString(),
    chain: 'hedera',
    currency: { address: cfg.currency.address, kind: cfg.currency.kind },
    validationHook: cfg.validationHook,
    minBidMicro: cfg.minBidMicro.toString(),
    gasBudgetHbar: '12',
    create: out.create ?? { supply: supply.toString(), durationBlocks: durationBlocks.toString(), floorMicroPerShare: floorPerShareMicro(AUCTION_FLOOR_USD, SUPPLY_SHARES).toString() },
    bids: '0',
    checkpointedBids: '0'
  };
  const { currency, market } = await hederaMarket(pub, wallet, row);
  out.currency = currency;
  out.factory = market.factory;
  const done = await createAuction(pub, wallet, {
    name: 'USDC Proof Successor Shares',
    caseIdHex: caseIdToBytes32(out.caseId),
    progress: row.create,
    market,
    save: async (p) => {
      out.create = p;
      await save();
    }
  });
  await record('deploy SuccessorShares', done.sharesTx);
  await record('factory.create (USDC CCA)', done.createTx);
  await record('fund auction', done.fundTx);
  await record('onTokensReceived', done.armTx);
  out.auction = { address: done.auction, ...(await contractInfo(done.auction)) };
  out.usdcSimulation = { auction: await simulateUsdcIn(pub, done.auction), controlCanonicalAuction: await simulateUsdcIn(pub, CANONICAL_AUCTION) };
  await save();

  const end = BigInt(done.endBlock);
  for (let head = await pub.getBlockNumber(); head < end; head = await pub.getBlockNumber()) await Bun.sleep(5_000);
  out.bidsAtEnd = (await readAuction(pub, done.auction)).bids.toString();

  let settle: SettleProgress = out.settle ?? {};
  for (let i = 0; i < 5 && !settle.done; i++) {
    settle = await settleAuction(pub, wallet, { auction: done.auction, progress: settle, save: async (p) => void (out.settle = p) });
  }
  await record('final checkpoint', settle.finalCheckpointTx);
  await record('sweepCurrency', settle.sweepCurrencyTx);
  await record('sweepUnsoldTokens', settle.sweepTokensTx);
  const [auctionShares, trusteeShares] = await Promise.all(
    [done.auction, wallet.account.address].map((a) => pub.readContract({ address: done.shares, abi: erc20Abi, functionName: 'balanceOf', args: [a] }))
  );
  out.result = { graduated: settle.graduated, winner: settle.winner, noWinnerReason: settle.noWinnerReason, auctionShares: auctionShares!.toString(), trusteeShares: trusteeShares!.toString(), supply: supply.toString() };
  out.trusteeHbarSpentThisRun = before - (await hbar());
  await save();
  console.log(JSON.stringify(out, null, 2));
} finally {
  await save();
  await closeOperators();
}
