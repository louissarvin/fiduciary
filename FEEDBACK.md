# Builder feedback: Uniswap CCA and Hedera

Fiduciary audits AI agents on Hedera testnet and winds down the ones that fail. In Chapter 11 the failed agent's identity is sold in a Uniswap Continuous Clearing Auction (CCA) v2.1.0: on Sepolia through the canonical factory `0x000000001F26a0044BaA66024e7b6599c61963F8`, and on Hedera testnet through the same factory bytecode, which we replayed there (section 2.6). Bids pass through our own validation hook, [`contracts/src/MinBidHook.sol`](contracts/src/MinBidHook.sol).

Every Uniswap item was rechecked on 2026-12-06 against the v2.1.0 source (tag `a56d422`), the live docs, and our code or chain history. Tags:

| Tag | Meaning |
|-|-|
| **BUILD** | Hit while building or running Fiduciary (2026-12-03 to 2026-12-05) |
| **FORK** | Reproduced in a Foundry test or script on a Sepolia fork |
| **SIM** | Reproduced on 2026-12-06 with `eth_call` against the live Sepolia factory (nothing sent) |
| **DOCS** | Page re-read on 2026-12-06 and still says this |

We did not call the Uniswap Trading API, so we have no request ids to report.

Live references used below:

| What | Where |
|-|-|
| Sepolia CCA run (TypeScript flow) | auction [`0xe2BaB56BDA86C28744385f5aF0E3caa12706A5F8`](https://sepolia.etherscan.io/address/0xe2BaB56BDA86C28744385f5aF0E3caa12706A5F8), create tx [`0xc7a827cc...0a41`](https://sepolia.etherscan.io/tx/0xc7a827ccef5e8857ead7dc804f9050a30003ed38f54c7bbda8787fc6fb370a41). One Permit2 bid, exit, claim, both sweeps. Record: [`backend/scripts/out/sepolia-cca-run.json`](backend/scripts/out/sepolia-cca-run.json) |
| Sepolia MinBidHook | [`0x4863fC038995412E443E8815c401d31697F26f0F`](https://sepolia.etherscan.io/address/0x4863fC038995412E443E8815c401d31697F26f0F) |
| Hedera testnet USDC CCA | auction [`0x886572194Fe0587fD520F6027b2F57Ad7B80c0fe`](https://hashscan.io/testnet/contract/0x886572194Fe0587fD520F6027b2F57Ad7B80c0fe), create tx [`0xc9ae7ba4...e725`](https://hashscan.io/testnet/transaction/1796455235.866596104). Two USDC bids from two accounts, a 0.5 USDC dust bid refused by the hook, graduated, 6.907407 USDC swept. Hook [`0x623Dbb789A2168B395b728E61d0e935D4e0DB735`](https://hashscan.io/testnet/contract/0x623Dbb789A2168B395b728E61d0e935D4e0DB735). Record: [`backend/scripts/out/cca-hedera-usdc-proof.json`](backend/scripts/out/cca-hedera-usdc-proof.json) |
| Hedera testnet CCA factory and lens replay | canonical addresses, runtime byte-identical to Sepolia. Record: [`backend/scripts/out/cca-hedera-deploy.json`](backend/scripts/out/cca-hedera-deploy.json) |
| HIP-551 close with ERC-8004 transfer | `0.0.10349667-1796320531-393845507`: 6 `CRYPTOTRANSFER` inners and 1 `CONTRACTCALL` inner, all `SUCCESS` |
| HIP-551 Chapter 7 closes | `0.0.10349667-1796326782-172020790`, `0.0.10349667-1796369803-170944817` |
| HIP-551 rollback (one inner fails, the whole batch reverts) | outer `0.0.10349667-1796384821-044145311` `INNER_TRANSACTION_FAILED`, inners `REVERTED_SUCCESS` and `INSUFFICIENT_ACCOUNT_BALANCE`. Record: [`backend/scripts/out/batch-revert-smoke.json`](backend/scripts/out/batch-revert-smoke.json) |


## 1. Uniswap Continuous Clearing Auction (v2.1.0)

The contracts did exactly what the source says in every run, and nothing below is a contract bug. The friction sits in the docs site guides, which still describe the pre-v2 API, and in behavior that is correct but undocumented where integrators look. Source links point at tag `v2.1.0`.

| # | Issue | Kind | Where |
|-|-|-|-|
| U1 | Guides call `initializeDistribution`, removed in v2 | Docs out of date | Local Deployment, Example Configuration, Deployments, TechnicalDocumentation |
| U2 | Step-packing snippet doesn't compile and is bit-reversed | Docs bug | Example Configuration, TechnicalDocumentation |
| U3 | Interfaces can't be imported without an SSH submodule and the optimism monorepo | Packaging | repo submodules, guides |
| U4 | ERC-20 bids need Permit2; no guide says so | Docs gap | all guides |
| U5 | Exit guide calls sweeps permissionless | Docs bug | Exit and Claim |
| U6 | Exit guide passes an undefined hint variable | Docs bug | Exit and Claim |
| U7 | A claim zeroes `bids(id).tokensFilled`; anyone can claim | Docs gap | NatSpec, Exit and Claim |
| U8 | Example's `requiredCurrencyRaised: 0` graduates any auction | Docs gap | Example Configuration |
| U9 | `startBlock` in the past is accepted | Docs gap, optional check | Example Configuration, factory |
| U10 | Floor must be on the absolute tick grid | Docs gap | Example Configuration, TechnicalDocumentation |
| U11 | Lens maps every checkpoint failure to `CheckpointFailed()` | Lens design | `AuctionStateLens` |
| U12 | CCALens missing from Deployments; testnets incomplete | Deployments | Deployments page, `deployments.json` |
| U13 | `uniswap-cca` plugin targets v1.1.0 and mis-encodes `configData` | Tooling bug | uniswap-ai |
| U14 | Two small errors in TechnicalDocumentation | Docs bug | TechnicalDocumentation |

### U1. The guides call factory functions that v2 removed (BUILD, SIM, DOCS)
- **Happened:** the [Local Deployment](https://developers.uniswap.org/docs/liquidity/liquidity-launchpad/guides/local-deployment) and [Example Configuration](https://developers.uniswap.org/docs/liquidity/liquidity-launchpad/guides/example-configuration) guides deploy `new ContinuousClearingAuctionFactory()` and call `initializeDistribution(...)` and `getAuctionAddress(...)`. v2.0.0 renamed these to `create(token, amount, configData, salt)` and `getAddress(token, amount, configData, salt, sender)` (CHANGELOG, #356), and the constructor now takes `address _protocolFeeController` ([`ContinuousClearingAuctionFactory.sol:20-49`](https://github.com/Uniswap/continuous-clearing-auction/blob/v2.1.0/src/ContinuousClearingAuctionFactory.sol#L20-L49)). `initializeDistribution` on the Sepolia factory reverts with empty data (SIM). The Local Deployment guide also lists only the v1.0.0-candidate factory `0x0000ccaD...FAa1D`, which the Deployments page says not to use, and both pages say the factory "has no constructor parameters". [`TechnicalDocumentation.md:73-86`](https://github.com/Uniswap/continuous-clearing-auction/blob/v2.1.0/docs/TechnicalDocumentation.md#L73-L86) still shows the old names, on `main` too.
- **Suggested fix:** regenerate the guide snippets from the v2.1.0 interfaces, link the address table to the Deployments page instead of copying it, and put a "written for vX.Y" banner on each guide.
- **Our code:** [`backend/src/modules/settlement/cca.ts:109-112`](backend/src/modules/settlement/cca.ts#L109-L112), [`contracts/script/CreateAuction.s.sol:59`](contracts/script/CreateAuction.s.sol#L59). We call `getAddress` before `create` so a crashed run resumes at a known address: [`cca.ts:338-344`](backend/src/modules/settlement/cca.ts#L338-L344), tested in [`contracts/test/AuctionLifecycle.fork.t.sol:75-84`](contracts/test/AuctionLifecycle.fork.t.sol#L75-L84).

### U2. The step-packing snippet doesn't compile, and its bit order is reversed (SIM, DOCS)
- **Happened:** the Example Configuration guide writes `bytes8 firstTranche = uint64(20_000) | (uint64(50) << 24);`. solc 0.8.26 rejects it: `Type uint64 is not implicitly convertible to expected type bytes8`. With an explicit `bytes8(...)` it compiles but puts `mps` in the low bits, while `StepLib.parse` reads `mps` from the top 24 bits and `blockDelta` from the low 40 ([`StepLib.sol:23-26`](https://github.com/Uniswap/continuous-clearing-auction/blob/v2.1.0/src/libraries/StepLib.sol#L23-L26)). The guide's three steps then parse as `mps = 0` with block deltas of 838,880,800, 822,183,584 and 20,877,216, and `create` reverts `InvalidStepDataMps(0, 10000000)` (`0xa9ac5820`, SIM). The same page's final script uses `AuctionStepsBuilder.addStep`, which packs correctly, so the page contradicts itself. It also calls a step a "`uint64` rate + block span"; the rate is a `uint24`. [`TechnicalDocumentation.md:229-235`](https://github.com/Uniswap/continuous-clearing-auction/blob/v2.1.0/docs/TechnicalDocumentation.md#L229-L235) has the same snippet.
- **Suggested fix:** show `abi.encodePacked(uint24(mps), uint40(blockDelta))` with the encoded result (the guide's schedule is `0x004e200000000032` `0186a00000000031` `3e8fa00000000001`), and list what `create` enforces: every `blockDelta > 0`, `sum(mps * blockDelta) == 1e7`, `sum(blockDelta) == endBlock - startBlock` ([`StepStorage.sol:105-111`](https://github.com/Uniswap/continuous-clearing-auction/blob/v2.1.0/src/StepStorage.sol#L105-L111)).
- **Our code:** [`contracts/script/CreateAuction.s.sol:97-103`](contracts/script/CreateAuction.s.sol#L97-L103), [`backend/src/modules/settlement/cca-params.ts:49-58`](backend/src/modules/settlement/cca-params.ts#L49-L58), test [`AuctionLifecycle.fork.t.sol:64-73`](contracts/test/AuctionLifecycle.fork.t.sol#L64-L73).

### U3. The interfaces can't be imported without an SSH submodule and the optimism monorepo (BUILD, DOCS)
- **Tried:** adding the repo as a Foundry dependency to import only the interfaces.
- **Happened:** `IContinuousClearingAuction.sol` imports `ILBPInitializer` from `liquidity-launcher` ([line 12](https://github.com/Uniswap/continuous-clearing-auction/blob/v2.1.0/src/interfaces/IContinuousClearingAuction.sol#L12)), so even interface-only use needs that submodule. A recursive submodule init of v2.1.0 pulls `liquidity-launcher` at `3a31035`, whose `.gitmodules` points `lib/openzeppelin-contracts` at `git@github.com:OpenZeppelin/openzeppelin-contracts.git` (fails on HTTPS-only CI) and pulls the full `ethereum-optimism/optimism` monorepo. Separately, the guide scripts import `src/interfaces/external/IDistributionContract.sol`, removed in v2.0.0 (#356); that folder now holds only `IERC20Minimal.sol`.
- **Suggested fix:** publish an interfaces-only package per release (structs, events, errors, factory, lens), switch the nested OpenZeppelin URL to HTTPS, and drop the `IDistributionContract` import from the guides.
- **Our code:** structs copied verbatim into [`contracts/src/interfaces/ICCA.sol:8-57`](contracts/src/interfaces/ICCA.sol#L8-L57); the Sepolia fork tests prove ABI compatibility with the deployed factory.

### U4. ERC-20 bids must go through Permit2, and no guide says so (BUILD, FORK)
- **Happened:** for a non-native currency `submitBid` calls Solady `SafeTransferLib.permit2TransferFrom` ([`ContinuousClearingAuction.sol:479`](https://github.com/Uniswap/continuous-clearing-auction/blob/v2.1.0/src/ContinuousClearingAuction.sol#L479)), which goes through Permit2 only. A bidder who approves the auction directly gets `TransferFromFailed()` (`0x7939f424`), which never mentions Permit2. Every guide bids in native ETH (`currency: address(0)`, `submitBid{value: amount}`), and neither the guides nor `TechnicalDocumentation.md` say bids use Permit2; the Overview names it only as a gas optimization. One more trap, from Permit2 itself: `approve(..., expiration = 0)` stores `block.timestamp`, so the allowance is dead after that block.
- **Suggested fix:** add an ERC-20 bid section: `currency.approve(PERMIT2, amount)`, then `PERMIT2.approve(currency, auction, amount, expiration)` with a future expiration, then `submitBid`.
- **Our code:** [`contracts/script/PlaceBid.s.sol:34-36`](contracts/script/PlaceBid.s.sol#L34-L36), [`backend/src/modules/settlement/cca.ts:943-953`](backend/src/modules/settlement/cca.ts#L943-L953). Sepolia txs: [USDC approve](https://sepolia.etherscan.io/tx/0x9e7240f64519e7c120b56be1dc5a19ff6dde5da731400cc06f10dcb018f77d4b), [Permit2 approve](https://sepolia.etherscan.io/tx/0x47e8fb1a08cf1bda37b135969e81833f7d18f46363b7a0117041ad5756b10840), [submitBid](https://sepolia.etherscan.io/tx/0x2f125d9270c99b9aec4ec3d2095fe1eb4189a7e72e945afcbdbccf317873707e).

### U5. The Exit guide says sweeps are permissionless; v2 restricts them (FORK, DOCS)
- **Happened:** the [Exit and Claim](https://developers.uniswap.org/docs/liquidity/liquidity-launchpad/guides/exit-bid) guide says `sweepUnsoldTokens` and `sweepCurrency` are "permissionless and can be called by anyone". Since v2.0.0 (#329) they revert `NotAuthorized(authorized, caller)` (`0xc55ddc97`) unless called by `tokensRecipient` or `fundsRecipient`, and a second call reverts `CannotSweepTokens` or `CannotSweepCurrency` ([`ContinuousClearingAuction.sol:663-691`](https://github.com/Uniswap/continuous-clearing-auction/blob/v2.1.0/src/ContinuousClearingAuction.sol#L663-L691)). The guide's script only works because its deployer is both recipients. The prose also says `currencyRecipient` while the code reads `fundsRecipient()`. `TechnicalDocumentation.md` gets this right, so the guide contradicts the repo.
- **Suggested fix:** align the guide with the technical doc: who can sweep, once each, `fundsRecipient` throughout.
- **Our code:** the trustee is both recipients and sweeps itself; a lost race on the token sweep counts as done: [`cca.ts:606-620`](backend/src/modules/settlement/cca.ts#L606-L620). Test that a stranger can't sweep: [`AuctionLifecycle.fork.t.sol:169-178`](contracts/test/AuctionLifecycle.fork.t.sol#L169-L178).

### U6. The Exit guide passes an undefined variable as a partial-exit hint (FORK, DOCS)
- **Happened:** the guide calls `exitPartiallyFilledBid(0, uint64(firstCheckpointBlock), lastCheckpointedBlock)`. `firstCheckpointBlock` is never defined, and the page doesn't explain either hint. The definitions live only in the NatSpec ([`IContinuousClearingAuction.sol:184-185`](https://github.com/Uniswap/continuous-clearing-auction/blob/v2.1.0/src/interfaces/IContinuousClearingAuction.sol#L184-L185)) and `TechnicalDocumentation.md:312-313`: the last checkpoint with clearing price strictly below `maxPrice`, and the first strictly above it, or 0. The obvious guess `(bid.startBlock, 0)` reverts `InvalidLastFullyFilledCheckpointHint()` (`0x6a009455`) whenever the checkpoint after `startBlock` is still below `maxPrice` ([`ContinuousClearingAuction.sol:541-547`](https://github.com/Uniswap/continuous-clearing-auction/blob/v2.1.0/src/ContinuousClearingAuction.sol#L541-L547)). It worked in our first fork run only because that bid's first checkpoint was also its last fully filled one.
- **Suggested fix:** define both hints on the guide page with a short walk of `checkpoints(block).next`, or add a lens view that returns them for a bid id.
- **Our code:** the walk in Solidity and TypeScript: [`contracts/script/SettleAuction.s.sol:92-102`](contracts/script/SettleAuction.s.sol#L92-L102), [`backend/src/modules/settlement/cca-params.ts:233-252`](backend/src/modules/settlement/cca-params.ts#L233-L252), used by [`cca.ts:745-751`](backend/src/modules/settlement/cca.ts#L745-L751).

### U7. Anyone can exit and claim any bid, and a claim zeroes `bids(id).tokensFilled` (FORK)
- **Happened:** `exitBid`, `exitPartiallyFilledBid`, `claimTokens` and `claimTokensBatch` have no caller check; assets always go to `bid.owner`. That is by design, and documented for claims (NatSpec line 190, `TechnicalDocumentation.md:385,399`). Not documented anywhere: `_internalClaimTokens` sets `tokensFilled = 0` ([`ContinuousClearingAuction.sol:649-659`](https://github.com/Uniswap/continuous-clearing-auction/blob/v2.1.0/src/ContinuousClearingAuction.sol#L649-L659)), and a repeat claim transfers nothing without reverting. Our first design picked the winner by summing `bids(id).tokensFilled` after the end. A rival could exit and claim the leader's bid first; the leader would then read 0 and the agent's identity would go to the rival. Our security review caught it, and a fork test reproduces it.
- **Suggested fix:** state in the `bids()` and `claimTokens` NatSpec and in the Exit guide that a claim clears `tokensFilled`, and that `BidExited(bidId, owner, tokensFilled, currencyRefunded)` ([line 416](https://github.com/Uniswap/continuous-clearing-auction/blob/v2.1.0/src/ContinuousClearingAuction.sol#L416), once per bid) is the durable fill record. Say that exits are permissionless too.
- **Our code:** fills come only from `BidExited` logs: [`SettleAuction.s.sol:8-11`](contracts/script/SettleAuction.s.sol#L8-L11), [`SettleAuction.s.sol:62-70`](contracts/script/SettleAuction.s.sol#L62-L70), [`cca.ts:491-495`](backend/src/modules/settlement/cca.ts#L491-L495), [`cca.ts:753-768`](backend/src/modules/settlement/cca.ts#L753-L768), [`cca.ts:805-812`](backend/src/modules/settlement/cca.ts#L805-L812). Claims are batched per owner: [`cca.ts:788-801`](backend/src/modules/settlement/cca.ts#L788-L801). PoC: [`AuctionLifecycle.fork.t.sol:111-139`](contracts/test/AuctionLifecycle.fork.t.sol#L111-L139).

### U8. The example's `requiredCurrencyRaised: 0` graduates any auction, dust included (FORK, DOCS)
- **Happened:** the Example Configuration sets `requiredCurrencyRaised: 0 // No graduation threshold`. Graduation is `currencyRaised >= requiredCurrencyRaised` ([`ContinuousClearingAuction.sol:167-169`](https://github.com/Uniswap/continuous-clearing-auction/blob/v2.1.0/src/ContinuousClearingAuction.sol#L167-L169)), so with 0 every auction graduates, including one that sold 2 of 100 shares. For us the largest holder takes the agent's identity, so one 1 USDC bid against a 50 USDC floor would have won it. The integration checklist in `TechnicalDocumentation.md:414` only warns against setting the value too high.
- **Suggested fix:** explain in the example what 0 means, and give `totalSupply * floorPrice / Q96` (full supply at the floor) as the usual value when a sale has to clear.
- **Our code:** [`contracts/script/CreateAuction.s.sol:87-88`](contracts/script/CreateAuction.s.sol#L87-L88), [`cca-params.ts:86-91`](backend/src/modules/settlement/cca-params.ts#L86-L91), [`cca-params.ts:151-152`](backend/src/modules/settlement/cca-params.ts#L151-L152). We also require a strict majority for the identity: [`cca-params.ts:197-207`](backend/src/modules/settlement/cca-params.ts#L197-L207). Tests: [`AuctionLifecycle.fork.t.sol:141-154`](contracts/test/AuctionLifecycle.fork.t.sol#L141-L154), [`contracts/test/SettleAuction.t.sol:53-58`](contracts/test/SettleAuction.t.sol#L53-L58).

### U9. A `startBlock` in the past is accepted (BUILD, SIM, DOCS)
- **Happened:** the constructor checks only `startBlock < endBlock` and `claimBlock >= endBlock` ([`StepStorage.sol:34-35`](https://github.com/Uniswap/continuous-clearing-auction/blob/v2.1.0/src/StepStorage.sol#L34-L35)); nothing reads `block.number`. An `eth_call` of `create` on the Sepolia factory with start and end 1,000 blocks in the past returns an auction address (SIM). The example uses `startBlock: uint64(block.number)`, but create, token transfer and `onTokensReceived` are separate transactions, so the auction opens before it is funded and early bids revert `TokensNotReceived`. In our Sepolia run they landed in blocks 12264468, 12264469 and 12264470; a start at the block the script was built in (12264467) would have passed before create even landed. A job that resumes with saved params can also create an auction whose window is already over.
- **Suggested fix:** recommend `startBlock = head + N` with room for create, fund and arm. Optionally have the factory reject `startBlock <= block.number`.
- **Our code:** `startBlock = head + 5`, and an undeployed config within 3 blocks of the head is rebuilt: [`cca-params.ts:18-20`](backend/src/modules/settlement/cca-params.ts#L18-L20), [`cca-params.ts:93-94`](backend/src/modules/settlement/cca-params.ts#L93-L94), [`cca.ts:304-314`](backend/src/modules/settlement/cca.ts#L304-L314), [`CreateAuction.s.sol:75-76`](contracts/script/CreateAuction.s.sol#L75-L76).

### U10. `floorPrice` must sit on the absolute `tickSpacing` grid (FORK, SIM, DOCS)
- **Happened:** the floor becomes the first tick, and `_getTick` requires `price % tickSpacing == 0` ([`TickStorage.sol:32,42`](https://github.com/Uniswap/continuous-clearing-auction/blob/v2.1.0/src/TickStorage.sol#L32-L42)), so an off-grid floor reverts `TickPriceNotAtBoundary()` (`0xd76fb50f`, SIM). The Example Configuration describes `floorPrice` only as the "minimum accepted price" and sets `tickSpacing == floorPrice`, which hides the rule. `TechnicalDocumentation.md:41` says bids sit at "multiples of `tickSpacing` above `floorPrice`", which reads as relative to the floor. A human price such as 0.50 USDC per 18-dp share rarely lands on the grid, and snapping down can hit 0 (`FloorPriceIsZero`) or fall under `MIN_FLOOR_PRICE = 2^32 + 1` (`FloorPriceTooLow`).
- **Suggested fix:** state that the floor and every bid price are absolute multiples of `tickSpacing`, with a snap-down example for a 6-dp currency and an 18-dp token.
- **Our code:** [`contracts/script/CreateAuction.s.sol:72-74`](contracts/script/CreateAuction.s.sol#L72-L74), [`cca-params.ts:24-33`](backend/src/modules/settlement/cca-params.ts#L24-L33).

### U11. `CCALens.state` reports every checkpoint failure as `CheckpointFailed()` (FORK)
- **Happened:** `clearingPrice()` is a stored value that only moves when someone transacts. Its NatSpec says so ([line 165](https://github.com/Uniswap/continuous-clearing-auction/blob/v2.1.0/src/interfaces/IContinuousClearingAuction.sol#L165)), no guide does, and in a fork run it read 0.95 while the true price was 0.97. Simulating `CCALens.state(auction)` gives the fresh price, but `revertWithState` catches any `checkpoint()` failure and reverts a bare `CheckpointFailed()` (`0xd027b090`) ([`AuctionStateLens.sol:33-49`](https://github.com/Uniswap/continuous-clearing-auction/blob/v2.1.0/src/lens/AuctionStateLens.sol#L33-L49)). `AuctionNotStarted` and `TokensNotReceived` look identical, so an agent can't tell "wait" from "the creator never called `onTokensReceived`".
- **Suggested fix:** catch `(bytes memory reason)` and forward it (for example `CheckpointFailed(bytes reason)`). In the docs, tell agents and indexers to read prices through the lens.
- **Our code:** [`cca.ts:394-416`](backend/src/modules/settlement/cca.ts#L394-L416) treats `CheckpointFailed` as "not started or not funded" and shows the floor.

### U12. CCALens is missing from the Deployments page, and the testnet list is incomplete (SIM, DOCS)
- **Happened:** neither the [Deployments](https://developers.uniswap.org/docs/liquidity/liquidity-launchpad/deployments) page nor `deployments.json` (generated 2026-11-09) has a CCALens record. Only the repo README lists one, v2.0.0 `0xc3C65F54...0f53`, without saying it is the lens to pair with v2.1.0 auctions (it is: v2.1.0 only bumps `blocknumberish`). The v2.1.0 factory has identical runtime code (keccak `0xa1d2a905...5cfa`) on Base Sepolia and Unichain Sepolia, but the page and the JSON list only Sepolia among testnets, and the lens address has no code on either chain (`eth_getCode` returns `0x`).
- **Suggested fix:** add per-chain CCALens records to `deployments.json`, say which lens pairs with which factory, list Base Sepolia and Unichain Sepolia, and deploy the lens there.
- **Our code:** hardcoded at [`cca-params.ts:8`](backend/src/modules/settlement/cca-params.ts#L8), read in [`cca.ts:401`](backend/src/modules/settlement/cca.ts#L401).

### U13. The `uniswap-cca` plugin targets v1.1.0 and encodes `configData` in a form no factory accepts (SIM)
- **Happened:** in uniswap-ai `main` (`989dbaf`, plugin v1.2.9), [`skills/deployer/SKILL.md`](https://github.com/Uniswap/uniswap-ai/blob/989dbafd07009769826f8692fe09b2cb2f686a24/packages/plugins/uniswap-cca/skills/deployer/SKILL.md) marks factory v1.1.0 `0xCCcc...0bD5` as "Recommended" (line 162), calls `initializeDistribution` (lines 216, 267), says the factory "will transfer `amount` tokens from your address" (line 321; no version pulls tokens), and encodes `AuctionParameters` flat: `abi.encode(field1, ...)` in Solidity (line 282) and `cast abi-encode "(address,...,bytes)"`, which encodes an argument list (line 242). Both v1.1.0 and v2.1.0 decode `abi.decode(configData, (AuctionParameters))` ([`ContinuousClearingAuctionFactory.sol:31`](https://github.com/Uniswap/continuous-clearing-auction/blob/v2.1.0/src/ContinuousClearingAuctionFactory.sol#L31)). For the same parameters the tuple encoding is 448 bytes and `create` succeeds; the flat one is 416 bytes and reverts with empty data (SIM).
- **Suggested fix:** move the skill to v2.1.0 (`create`, `getAddress`, current address), encode the struct as one tuple (`abi.encode(params)` or `cast abi-encode "f((address,...,bytes))" "(...)"`), and drop the token-pull claim.
- **Our code:** [`cca-params.ts:68-70`](backend/src/modules/settlement/cca-params.ts#L68-L70), [`cca-params.ts:157`](backend/src/modules/settlement/cca-params.ts#L157), `abi.encode(params(...))` at [`CreateAuction.s.sol:59`](contracts/script/CreateAuction.s.sol#L59).

### U14. Two small errors in `TechnicalDocumentation.md` (DOCS)
- Line 289 declares `CheckpointUpdated(uint256 indexed blockNumber, ...)`; the event in [`IContinuousClearingAuction.sol:109`](https://github.com/Uniswap/continuous-clearing-auction/blob/v2.1.0/src/interfaces/IContinuousClearingAuction.sol#L109) has no indexed field, so a topic filter built from the doc matches nothing.
- Line 420, under the heading "Extra funds sent to the auction are not recoverable", says currency sent directly "will not be lost". It presumably means "will be lost".

**Dropped after re-verification:** an earlier draft reported that a post-end `checkpoint()` ran out of gas at the unpadded estimate on an anvil fork. After `endBlock`, `checkpoint()` always computes the `END_BLOCK` checkpoint ([`ContinuousClearingAuction.sol:420-427`](https://github.com/Uniswap/continuous-clearing-auction/blob/v2.1.0/src/ContinuousClearingAuction.sol#L420-L427)), so its work doesn't depend on the landing block, and we never saw it on Sepolia. We still pad CCA gas by 30% ([`cca.ts:177-186`](backend/src/modules/settlement/cca.ts#L177-L186)), but we can't pin this on CCA.


## 2. Hedera

### 2.1 x402 on Hedera (Blocky402 and x402.org, `@x402/*@2.33.0`)

**H1. Blocky402's testnet Bazaar lists `http://localhost` resources, ours included (BUILD)**
- **Happened:** a paid call settled through Blocky402 publishes whatever `resource` URL the 402 advertises. Today `GET https://api.testnet.blocky402.com/discovery/resources` returns 21 items. About half point to `http://localhost:*` or `http://127.0.0.1:*`, and one of them is our own `http://localhost:3700/audit` from a local run.
- **Suggested fix:** the facilitator should reject non-https or loopback `resource.url` values before listing. Sellers would also benefit from a way to delist.
- **Our code:** we only attach the Bazaar extension when `PUBLIC_URL` is https: [`backend/src/lib/x402/server.ts:100-114`](backend/src/lib/x402/server.ts#L100-L114).

**H2. Facilitator order decides both the fallback and the Bazaar listing (BUILD)**
- **Happened:** we pass `[Blocky402, x402.org]`. The resource server picks the facilitator per (version, network, scheme) once, at `initialize()`, so x402.org only takes over if Blocky402's `/supported` fails at startup, not when it fails mid-run. x402.org has no `bazaar` extension, so routes it settles never get listed.
- **Suggested fix:** document per-request failover (or its absence) and which facilitators support Bazaar on `hedera:testnet`.
- **Our code:** [`backend/src/lib/x402/server.ts:63-67`](backend/src/lib/x402/server.ts#L63-L67). Defaults: [`backend/src/config/main-config.ts:34-35`](backend/src/config/main-config.ts#L34-L35).

**H3. HBAR pricing needs extra setup on both seller and buyer (BUILD)**
- **Happened:** a `"$1.00"` price never resolves to HBAR, because the default money conversion throws for asset `0.0.0`. On the buyer side, the default spend controls only pass the network's default asset (USDC on Hedera), so an HBAR-only seller makes the default client throw "rejected by spendControls".
- **Suggested fix:** document an HBAR example on both sides in the Hedera scheme docs.
- **Our code:** seller price function returning `{ asset: '0.0.0', amount }`: [`backend/src/lib/x402/server.ts:50-54`](backend/src/lib/x402/server.ts#L50-L54). Buyer `allowedAssets` for HBAR: [`demo-agent/src/buyer.ts:14`](demo-agent/src/buyer.ts#L14), [`backend/src/modules/audit/testBuy.ts:133`](backend/src/modules/audit/testBuy.ts#L133).

**H4. The handler can't see who paid (BUILD)**
- **Happened:** `x402Context` doesn't expose the verified payment (x402 issue #4396). The spec text and the 2.33.0 code also disagree on `SettleResponse`: the spec says `transactionId` and calls `payer` the fee payer, while the code returns `transaction` and `payer` is the debited buyer. A third-party facilitator may run either version.
- **Suggested fix:** expose the verified payer and the expected tx id on `x402Context`, and align the spec with the code.
- **Our code:** we decode the signed transfer to get the payer and tx id: [`backend/src/lib/x402/server.ts:28-42`](backend/src/lib/x402/server.ts#L28-L42).

**H5. Paid handlers have to finish well inside the 120 s transaction window (BUILD)**
- **Happened:** the Hedera client signs a transfer that is valid for 120 s from a start backdated 3 to 8 s, whatever `maxTimeoutSeconds` says (the default is 300). In the default `authorization` flow the handler runs before settlement, so a slow handler lets the transfer expire. Verify doesn't check expiry. The transfer just fails at settle.
- **Suggested fix:** state the real budget in the Hedera scheme docs, and make verify reject transfers about to expire.
- **Our code:** we advertise `maxTimeoutSeconds: 120` ([`backend/src/lib/x402/server.ts:51-53`](backend/src/lib/x402/server.ts#L51-L53)) and give Haiku Desk's model call a 20 s timeout ([`demo-agent/src/haiku.ts:4-5`](demo-agent/src/haiku.ts#L4-L5)).

### 2.2 Mirror node (testnet REST)

**M1. List rows carry no payer field (BUILD)**
- **Happened:** `/api/v1/transactions` rows have `transaction_id`, `transfers`, `nonce` and more, but no `payer_account_id` (we checked the key list today). For audits we need to know who paid and who signed.
- **Suggested fix:** add `payer_account_id`, or document that the payer is the `transaction_id` prefix.
- **Our code:** [`backend/src/lib/hedera/ids.ts:14-15`](backend/src/lib/hedera/ids.ts#L14-L15), used across [`backend/src/modules/audit/books.ts:29-35`](backend/src/modules/audit/books.ts#L29-L35).

**M2. The account balance trails the transaction list by about 30 s (BUILD)**
- **Happened:** when we paid for a self-audit and audited right away, the books summed from `/transactions` included the payment, but `/accounts/{id}` still showed the old balance. The tie-out failed. The gap closed in about 30 s.
- **Suggested fix:** document that `balance.timestamp` can lag the latest transaction and that clients should compare as of that timestamp.
- **Our code:** tie only the transactions at or before `balance.timestamp`, then retry with the delta: [`backend/src/modules/audit/books.ts:198-235`](backend/src/modules/audit/books.ts#L198-L235). If it still doesn't tie, we issue no opinion: [`backend/src/modules/audit/pipeline.ts:68-75`](backend/src/modules/audit/pipeline.ts#L68-L75).

**M3. Auto-created (faucet, hollow) accounts are hard to trace back to their creator (BUILD)**
- **Happened:** the portal faucet funds an EVM address, which auto-creates a hollow account. The `CRYPTOCREATEACCOUNT` is a child record (`nonce > 0`), and `?account.id=` doesn't return it. We had to query `?timestamp=<created_timestamp>` and then fetch the whole tx-id bundle to find the parent transfer at `nonce 0`. Hollow accounts also can't pay x402, because verify needs an on-chain key. They have to send one self-signed transaction first.
- **Suggested fix:** a `creator`/`funded_by` field on accounts, or a documented recipe for auto-created accounts.
- **Our code:** [`backend/src/modules/audit/graph.ts:21-45`](backend/src/modules/audit/graph.ts#L21-L45), [`demo-agent/scripts/setup-demo.ts:105-115`](demo-agent/scripts/setup-demo.ts#L105-L115), [`setup-demo.ts:139-149`](demo-agent/scripts/setup-demo.ts#L139-L149).

**M4. An empty page isn't the end of the results (BUILD)**
- **Happened:** testnet serves time-sliced pages. A page can come back with zero rows and a non-null `links.next`.
- **Suggested fix:** say this next to the pagination docs.
- **Our code:** [`backend/src/lib/hedera/mirror.ts:92-102`](backend/src/lib/hedera/mirror.ts#L92-L102).

**M5. EVM transactions show the relay as payer (BUILD)**
- **Happened:** every `ETHEREUMTRANSACTION` we saw through Hashio has transaction-id payer `0.0.7314364` (the relay operator), while the fee is charged to the EVM sender. A naive audit books the relay as a counterparty.
- **Suggested fix:** document this, or add the sender account to the row.
- **Our code:** [`backend/src/modules/audit/constants.ts:12-13`](backend/src/modules/audit/constants.ts#L12-L13), [`backend/src/modules/audit/books.ts:29-35`](backend/src/modules/audit/books.ts#L29-L35).

### 2.3 HIP-551 atomic batch (`@hiero-ledger/sdk@2.90.1`)

This worked well. We ran five batches live, including one with an ERC-8004 `transferFrom` as the last inner (see the live references at the top). One `batchify(client, key)` per inner and one signature on the outer was all it took.

**B1. The docs' JavaScript samples use methods the JS SDK doesn't have (BUILD, DOCS)**
- **Happened:** https://docs.hedera.com/native/transactions/batch.md calls `getInnerTransactionIds()`, `addTransaction()` and `getTransactions()` in JavaScript. SDK 2.90.1 has `addInnerTransaction()` and the getters `innerTransactionIds` / `innerTransactions` (`BatchTransaction.d.ts` lines 83 and 108). One block is labeled "go JavaScript".
- **Suggested fix:** regenerate the JS samples from the SDK typings.
- **Our code:** [`backend/src/modules/settlement/batch.ts:147-157`](backend/src/modules/settlement/batch.ts#L147-L157).

**B2. Inner receipt queries throw unless status validation is off (BUILD)**
- **Happened:** `TransactionReceiptQuery` treats any receipt status other than `SUCCESS` as an error by default, so reading per-inner results after a batch (for example `REVERTED_SUCCESS` on rolled-back inners) throws instead of returning the status. The batch page doesn't mention this.
- **Suggested fix:** add a "reading inner results" section: `setValidateStatus(false)` per inner id, or one mirror call on the outer id, which returns every inner with `parent_consensus_timestamp`.
- **Our code:** [`backend/src/modules/settlement/batch.ts:177-191`](backend/src/modules/settlement/batch.ts#L177-L191), mirror path [`backend/src/modules/settlement/receipts.ts:9-28`](backend/src/modules/settlement/receipts.ts#L9-L28).

**B3. The contract call must be the last inner (worked, worth a louder note)**
- The docs state it. We enforce it in code, because a misplaced `ContractExecuteTransaction` costs a failed batch plus inner fees: [`backend/src/modules/settlement/batch.ts:144-146`](backend/src/modules/settlement/batch.ts#L144-L146).

### 2.4 ERC-8004 on Hedera

**E1. Which address is `msg.sender` for a HAPI `ContractExecute`? (BUILD)**
- **Happened:** for an ECDSA account with an EVM alias, `msg.sender` inside a HAPI `ContractExecute` (including a batch inner) is the alias derived from the key, not the long-zero address the mirror shows in `from`. The identity approval therefore has to target the trustee's alias. We worked this out from mirror logs of other teams' `register` calls, then proved it with our own batch.
- **Suggested fix:** state in the EVM account model docs which address `msg.sender` is for HAPI contract calls from ECDSA and ED25519 accounts.
- **Our code:** `eth_call` preflight as the trustee's EVM address before any batch: [`backend/src/lib/evm/erc8004.ts:45-53`](backend/src/lib/evm/erc8004.ts#L45-L53), [`backend/src/modules/settlement/close.ts:140-146`](backend/src/modules/settlement/close.ts#L140-L146). We match all three address forms of an account: [`backend/src/lib/hedera/mirror.ts:189-201`](backend/src/lib/hedera/mirror.ts#L189-L201).

### 2.5 Testnet funding

**F1. The portal faucet's 100 HBAR daily limit is shared between the web UI and the CLI disbursement API (BUILD)**
- **Happened:** our setup script funds fresh buyer accounts through `POST https://portal.hedera.com/api/disbursement/cli`. On 2026-12-04 that, combined with manual UI use, hit the 100 HBAR/day cap. That blocked new arm's-length buyers for our Chapter 11 demo until the reset (about 00:45 WIB the next day). Neither surface showed how much quota was left.
- **Suggested fix:** show the remaining daily quota and reset time in the UI and in the API error.
- **Our code:** [`demo-agent/scripts/setup-demo.ts:117-127`](demo-agent/scripts/setup-demo.ts#L117-L127). When funding fails it pauses and prints the addresses to fund by hand: [`setup-demo.ts:202-206`](demo-agent/scripts/setup-demo.ts#L202-L206).

**F2. The Circle faucet reported "Tokens sent", but Hedera testnet USDC never arrived (BUILD)**
- **Happened:** on 2026-12-03 we requested testnet USDC for four Hedera accounts (auto-association `-1`, so association wasn't the problem). Each request said "Tokens sent". Nothing arrived, while distributor `0.0.11920` kept sending to other accounts. A retry at 23:32 WIB failed the same way.
- **Impact:** until we associated the token by hand (F3), our demo ran on HBAR only. USDC is still offered first in every 402, and the browser falls back to HBAR when the payer holds no USDC.
- **Our code:** [`backend/src/lib/x402/server.ts:50-54`](backend/src/lib/x402/server.ts#L50-L54).

### 2.6 Uniswap CCA deployed directly on Hedera testnet

Run on 2026-12-04: factory and CCALens deployed, then one full auction (create, fund, two Permit2 bids, final checkpoint, sweeps, one full and one partial exit, claims). Records: `backend/scripts/out/cca-hedera-deploy.json` and `backend/scripts/out/cca-hedera-run.json` (every tx with its HashScan link). Auction `0xCd208a827C276Ded8b5cFa767b6925d421Ba4Cf9`, create tx `0x4e8e7e2b...1176`. Currency was `tUSD`, a 6-dp ERC-20 we issued for the run, because we have no Hedera testnet USDC (F2).

**C1. CCA is not on Hedera testnet, but Uniswap's own CREATE2 calls replay onto the canonical addresses (BUILD)**
- **Happened:** `eth_getCode` on Hashio returned `0x` for the factory `0x000000001F26a0044BaA66024e7b6599c61963F8` and the lens `0xc3C65F5453A3674aDb693cbdA3C842545cD30f53`. Permit2 `0x000000000022D473030F116dDEE9F6B43aC78BA3` was already there, matching Sepolia's bytecode except its two immutables (chain id, domain separator), and so was the deterministic deployer `0x4e59b44847b379578588920cA78FbF26c0B4956C`. We sent the calldata of Uniswap's Sepolia deployment txs (`0x695f371d...3581`, `0xbfaec2db...f6cf`) to that deployer on Hedera. Both contracts landed at the canonical addresses, and their runtime code is byte-identical to Sepolia's. Cost: 9.29 HBAR (factory, 5.25M gas) and 1.53 HBAR (lens). Our v2.1.0 build (solc 0.8.26, via_ir factory) reproduces the same initcode.
- **Also:** `script/deploy/DeployContinuousAuctionFactory.s.sol` at v2.1.0 still names `0x00cCa200...0632` and salt `0x7cda...acf1`. The live factory was deployed with salt `0x0f84ad42...9828`. This is fixed on `main` (#364, 2026-07-13) except for a stale `@dev` comment; it still applies to anyone building from the v2.1.0 tag.
- **Suggested fix:** list Hedera (296) on the Deployments page now that the addresses exist there, and fix the stale salt and address in the deploy script.
- **Our code:** [`backend/scripts/cca-hedera-deploy.ts:17-47`](backend/scripts/cca-hedera-deploy.ts#L17-L47).

**C2. The factory initcode is 188 bytes under Hedera's creation calldata cap (BUILD, DOCS)**
- **Happened:** the factory initcode is 24,388 bytes. The gas and Ethereum transaction pages give the jumbo `ethereumData` cap as "24KB (creation) / 128KB (call)", and the deploying page says the value is "network-configurable" without stating it. Our deploy was a call to the CREATE2 deployer, so the 128KB limit applied. A plain `forge create` of the factory has only 188 bytes of headroom if the cap is exactly 24,576.
- **Suggested fix:** publish the exact live values (and the config keys) on the deploying page.

**C3. CCA schedules by `block.number`, which Hedera documents as "not recommended" (BUILD, DOCS)**
- **Happened:** the deploying page maps `block.number` to "the index of the record file (not recommended, use `block.timestamp`)". CCA's start, end, claim block and supply steps are all block numbers. Our 40-block auction ran blocks 43919997 to 43920037, about 2 s per block, and cleared correctly. The duration in wall-clock time is still approximate, and the docs don't promise a cadence.
- **Suggested fix:** document the target record-file interval and whether it can change, so block-scheduled contracts can size their windows.

**C4. Relayed EVM txs are paid in HAPI by the relay operator, and the mirror `from` is long-zero (BUILD)**
- **Happened:** every Hashio tx in our run shows a Hedera transaction id starting with `0.0.7314364` (the relay operator), while gas is debited from the signer (TRUSTEE paid 11.09 HBAR). `/contracts/results/{hash}` reports `from` as the long-zero `0x...9dec63` (`0.0.10349667`), not the ECDSA EVM address that signed.
- **Impact:** tracing an account's spend by HAPI payer misses its relayed EVM txs. Match on contract results `from` across all three address forms (see E1).
- **Our code:** [`backend/scripts/cca-hedera-lib.ts:9-21`](backend/scripts/cca-hedera-lib.ts#L9-L21).

**C5. Cost and open questions (BUILD)**
- The opcode gas matches Ethereum, but at a gas price of 1,860 gwei-equivalent the CCA path costs real HBAR: `create` used 3.86M gas (6.83 HBAR), and a full lifecycle with two bids came to about 12 HBAR. On Sepolia it costs a fraction of a cent.
- We did not test an HTS token as the currency. HIP-376 approvals should let Permit2 pull it, but the auction contract would also have to hold the token, which raises association. We also did not test native HBAR as the currency, where `msg.value` is in tinybars (8 dp) while the RPC uses weibars (18 dp).

### 2.7 HTS USDC as CCA currency (2026-12-05)

**C6. A factory-made CCA cannot hold HTS tokens; auto-association is inherited from the creator (BUILD, DOCS)**
- **Happened:** a USDC (0.0.429274) transfer into a canonical-factory auction reverts `TOKEN_NOT_ASSOCIATED_TO_ACCOUNT`. An EVM-created contract copies `maxAutoAssociations` from its creating contract (hiero `SynthTxnUtils.synthContractCreationFromParent`), and a top-level EVM create gets 0. The canonical factory has 0. HAS `setUnlimitedAutomaticAssociations` dispatches a CryptoUpdate, which refuses contract accounts, and ContractUpdate needs an admin key.
- **Workaround:** a single HAPI ContractCreate (HIP-904, `max_automatic_token_associations = -1`, no admin key) of the deterministic-deployer bytecode, 0.0.11740323 (22.87 HBAR, $1 base fee). We then replayed Uniswap's factory CREATE2 calldata through it. The resulting factory `0x380bc54F14dFa24B077a477b54cDA044936566e7` is byte-identical to the canonical one, and it and its auctions show -1 and a self key. Proof auction `0x544E517FfD97d0c7a1d528d0a4128E8096779FCd`: a simulated USDC transfer in succeeds; it ended unsold and the shares were swept back. Records: `backend/scripts/out/cca-hedera-usdc-setup.json`, `cca-hedera-usdc-auction.json`.
- **Real USDC bids (2026-12-05):** auction [`0x886572194Fe0587fD520F6027b2F57Ad7B80c0fe`](https://hashscan.io/testnet/contract/0x886572194Fe0587fD520F6027b2F57Ad7B80c0fe) (0.0.11741604), created through the factory above. HAIKU_OWNER bid 6 USDC ([tx](https://hashscan.io/testnet/transaction/1796455312.134076104)) and AUDITOR 2 USDC ([tx](https://hashscan.io/testnet/transaction/1796455332.902890132)), each a USDC transfer into 0.0.11741604. A 0.5 USDC dust bid was refused by MinBidHook with `ValidationHookCallFailed` ([tx](https://hashscan.io/testnet/transaction/1796455352.574003574)). The auction graduated at 0.70 USDC per share: 6.907407 USDC swept to TRUSTEE, AUDITOR refunded 1.092592 USDC on exit, HAIKU_OWNER won with 8.70 of 10 shares. The USDC came from the Circle faucet after an explicit TokenAssociate (F3). Record: [`backend/scripts/out/cca-hedera-usdc-proof.json`](backend/scripts/out/cca-hedera-usdc-proof.json).
- **Open risk:** a bidder can spend their USDC, dissociate (or set auto-associations to 0), and their `exitBid` refund then reverts. That blocks a settle loop that exits every bid in order. CCA can't route around it, and ERC-20 USDC blocklisting has the same shape.
- **Suggested fix:** document the inheritance rule on the token-association page, and allow `max_automatic_token_associations` on child creates (or a self-call system function for contracts).

**F3. The Circle faucet reports "tokens sent" for Hedera testnet USDC but delivers nothing to an unassociated account (BUILD, DOCS)**
- **Happened:** on Dec 3 and twice on Dec 5 the faucet confirmed sends to HAIKU_OWNER (0.0.10349727) and HAIKU_DESK, and the mirror showed no USDC (0.0.429274) transfer. Both accounts have `max_automatic_token_associations = -1`, so HIP-904 auto-association should have accepted the token. After an explicit TokenAssociate (HAIKU_OWNER at consensus 1796454475), the next faucet request arrived. AUDITOR (0.0.10349659) behaved the same way.
- **Impact:** the faucet's success message is not proof of delivery, and unlimited auto-association does not help.
- **Suggested fix:** associate first, or have the faucet surface the failed transfer status. Document this on the faucet page for Hedera.
