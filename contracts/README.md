# Fiduciary contracts

The Solidity side of Chapter 11. When a bankrupt agent still has a business worth selling, Fiduciary mints a fixed supply of `SuccessorShares` for the case and sells them in a Uniswap Continuous Clearing Auction (CCA v2.1.0). `MinBidHook` is the auction's validation hook: it keeps dust bids and keyless winners out. The majority holder after settlement receives the agent's ERC-8004 identity in the HIP-551 close.

Foundry, Solidity 0.8.26, optimizer 200 runs, dependencies via Soldeer (OpenZeppelin 5.7.0, forge-std 1.17.0). The backend never shells out to Foundry: it drives the same flow with viem (`backend/src/modules/settlement/cca.ts`) and ships the SuccessorShares artifact copied by `backend/scripts/sync-artifacts.ts`.

## Contracts

| Contract | What it does |
|:-|:-|
| `src/MinBidHook.sol` | Stateless `IValidationHook` + ERC-165. Rejects a bid below `minBidAmount` (`BidBelowMinimum`). If `requireEoaOwner` is set, the bid owner must hold a key: it must be `tx.origin` or carry an EIP-7702 delegation designator, and never a Hedera HIP-583 long-zero address (`OwnerNotEOA`). No storage, so one deployment serves every auction in the same currency. The constructor refuses a hook with no rules (`NoRules`) |
| `src/SuccessorShares.sol` | Plain ERC-20, whole supply minted once to the trustee, immutable `caseId` and `trustee`. No mint, burn, fee or rebase, because the CCA requires a plain token and checks `balance >= totalSupply` |
| `src/interfaces/ICCA.sol` | Minimal CCA v2.1.0 (commit a56d422) interfaces with structs copied verbatim; ABI compatibility with the deployed factory is proven by the Sepolia fork tests |
| `src/interfaces/IValidationHook.sol` | The CCA validation hook interface |
| `script/hedera/HederaTestUSD.sol` | Self-issued 6-decimal `tUSD` for the first Hedera CCA run, when no testnet USDC was obtainable. No value |
| `script/hedera/AutoAssocProbe.sol` | Two-level CREATE2 probe that showed Hedera passes `maxAutomaticTokenAssociations` from a parent contract to its children |

Why the owner check matters: the winner receives an ERC-8004 NFT on Hedera. An owner that is a contract, a counterfactual address or a long-zero alias could not use it. Empty code is not proof of a key (a contract in construction has none), so the hook accepts only the signer or a 7702 designator (`src/MinBidHook.sol:46`).

## Deployments

| Contract | Network | Address | Proof |
|:-|:-|:-|:-|
| MinBidHook v2 (1 USDC min, EOA owner) | Sepolia | `0x4863fC038995412E443E8815c401d31697F26f0F` | `broadcast/DeployMinBidHook.s.sol/11155111/run-latest.json`, tx `0xc69a69ab6b3fe87e3416b4de57a45f0e7e2ab97f4da6da7ad91f09ff922695f9` |
| MinBidHook v2 (1,000,000 atomic min, EOA owner) | Hedera testnet (`0.0.11733138`) | `0x623Dbb789A2168B395b728E61d0e935D4e0DB735` | `broadcast/DeployMinBidHook.s.sol/296/run-latest.json`, tx `0x5b394b50d7f948fdfe2e91a3afacd77d6afdd2740bbf22960d9f819e315a23b9` |

Both were deployed with constructor arguments `(1000000, true)` and have the same codehash (`0xeeced430...49abc`, 1055 runtime bytes, checked on chain on 2026-12-06). Details, including the superseded v1 hooks that accepted long-zero owners, are in `backend/scripts/out/min-bid-hook.json` and `min-bid-hook-hedera.json`.

Related Hedera deployments made from `backend/scripts` (not Foundry broadcasts), recorded in `backend/scripts/out/`:

| What | Address | Record |
|:-|:-|:-|
| CCA factory replayed at the canonical address | `0x000000001F26a0044BaA66024e7b6599c61963F8` | `cca-hedera-deploy.json` (runtime identical to Sepolia) |
| CCALens replayed at the canonical address | `0xc3C65F5453A3674aDb693cbdA3C842545cD30f53` | `cca-hedera-deploy.json` |
| USDC CCA factory (canonical bytecode, created through an auto-associating deployer, `maxAutomaticTokenAssociations = -1`) | `0x380bc54F14dFa24B077a477b54cDA044936566e7` | `cca-hedera-usdc-setup.json` |

The canonical factory on Hedera cannot hold HTS USDC: a simulated USDC transfer to it reverts with `TOKEN_NOT_ASSOCIATED_TO_ACCOUNT`, while the same transfer to `0x380bc54F...66e7` succeeds. Auctions it creates inherit auto-association, which is how the USDC auction below could receive bids.

## How CCA v2.1.0 is used

```mermaid
sequenceDiagram
  participant T as Trustee
  participant F as CCA factory
  participant A as Auction
  participant H as MinBidHook
  participant B as Bidder
  T->>T: deploy SuccessorShares (100e18 to trustee)
  T->>F: create(shares, 100e18, params, salt)
  T->>A: transfer 100e18 shares, onTokensReceived
  B->>A: submitBid(maxPrice, amount, owner, prevTick, hookData) via Permit2
  A->>H: validate(maxPrice, amount, owner, sender, hookData)
  H-->>A: revert below minimum or keyless owner
  T->>A: checkpoint (each block range)
  T->>A: sweepCurrency, sweepUnsoldTokens
  B->>A: exit bid, claimTokens
  T->>T: winner = majority holder from BidExited logs
```

- Supply is 100 shares (18 decimals). Floor is the decided going-concern value per share, in Q96 at tick spacing `Q96 / 1e16`, and `requiredCurrencyRaised` equals the floor times supply so dust cannot graduate an auction (`script/CreateAuction.s.sol`, mirrored in `backend/src/modules/settlement/cca-params.ts`).
- The schedule releases supply evenly over the duration (`MPS = 1e7` milli-bips in total).
- Bids go through Permit2 with exact-amount approvals (`script/PlaceBid.s.sol`).
- Settlement runs a final checkpoint, both sweeps, exits every bid with checkpoint hints, batch-claims per owner and picks the largest holder only if it holds more than half the supply (`script/SettleAuction.s.sol:26`, `:105`).

## Scripts

| Script | Env | What it does |
|:-|:-|:-|
| `script/DeployMinBidHook.s.sol` | `DEPLOYER_PRIVATE_KEY`, `MIN_BID_MICRO` (default 1e6), `REQUIRE_EOA_OWNER` (default true) | Deploys the shared hook |
| `script/CreateAuction.s.sol` | `TRUSTEE_SEPOLIA`, `AGENT_NAME`, `CASE_ID`, `FLOOR_MICRO_USDC`, `DURATION_BLOCKS` (300), `VALIDATION_HOOK` | Deploys a case's SuccessorShares and lists the full supply on Sepolia against Circle USDC `0x1c7D4B196Cb0C7B01d743Fbc6116a902379C7238` |
| `script/PlaceBid.s.sol` | `BIDDER`, `AUCTION`, `AMOUNT_MICRO_USDC`, `MAX_PRICE_MICRO_USDC` | Permit2 bid |
| `script/SettleAuction.s.sol` | `TRUSTEE_SEPOLIA`, `AUCTION` | Checkpoint, sweeps, exits, claims, winner |

```bash
forge script script/DeployMinBidHook.s.sol --rpc-url sepolia --broadcast
forge script script/DeployMinBidHook.s.sol --rpc-url hedera_testnet --broadcast
```

`sepolia` reads `SEPOLIA_RPC_URL`; `hedera_testnet` is Hashio (`foundry.toml`). Verification on Etherscan reads `ETHERSCAN_API_KEY`. Private keys come from env only.

## Live auctions driven by this design

| Run | Chain | Auction | Result | Record |
|:-|:-|:-|:-|:-|
| Backend TypeScript flow, Permit2 bid | Sepolia | `0xe2BaB56BDA86C28744385f5aF0E3caa12706A5F8` | Graduated at 0.50 USDC per share, 4.999999 USDC to the trustee | `backend/scripts/out/sepolia-cca-run.json` |
| Self-issued tUSD | Hedera testnet | `0xCd208a827C276Ded8b5cFa767b6925d421Ba4Cf9` | Graduated at 0.80 tUSD per share | `backend/scripts/out/cca-hedera-run.json` |
| Hedera testnet USDC `0.0.429274` with MinBidHook | Hedera testnet (`0.0.11741604`) | `0x886572194Fe0587fD520F6027b2F57Ad7B80c0fe` | Two bidders; a 0.50 USDC dust bid reverted with `ValidationHookCallFailed`; graduated at 0.70 USDC per share, the winner filled about 8.70 of 10 shares, 6.907407 USDC to the trustee | `backend/scripts/out/cca-hedera-usdc-proof.json` |

All three were proof runs outside a bankruptcy case, and every bidder was one of our own accounts. The Hedera tUSD run is disclosed as such in its record.

## Build and test

```bash
forge soldeer install
forge build
forge test
```

Without `SEPOLIA_RPC_URL` the two fork suites are skipped:

```
Ran 8 test suites: 36 tests passed, 0 failed, 2 skipped (38 total tests)
```

With a Sepolia RPC the fork suites run against the real factory:

```bash
SEPOLIA_RPC_URL=https://ethereum-sepolia-rpc.publicnode.com forge test
```

```
Ran 8 test suites: 50 tests passed, 0 failed, 0 skipped (50 total tests)
```

Measured on 2026-12-06. Suites: MinBidHook (18, with fuzzing of minimum, long-zero owners and designator code), MinBidHook fork (6, the hook wired into a real CCA), AuctionLifecycle fork (8, create, bid, checkpoint, settle), CreateAuction (6), SettleAuction (5), SuccessorShares (4), HederaTestUSD (2), AutoAssocProbe (1). CI runs everything except the fork suites.

## Security notes

- Contracts in `src` have no owner, no upgrade path and no storage beyond immutables.
- Slither and Aderyn were run on `src` with no findings left open. `src` was not edited afterwards, so the deployed bytecode metadata still matches the source.
- Scripts use `SafeERC20` for token moves and `SafeCast` for narrowing.
- `MinBidHook` uses `tx.origin` only as an identity check (is the owner the signer), never for authorization.
- On Hedera, EIP-7702 is not enabled, so only the signer path applies there; the relayed `tx.origin` was verified to be the signer, not the relay operator (`backend/scripts/out/min-bid-hook-hedera.json`).
