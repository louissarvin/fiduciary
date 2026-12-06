# Fiduciary web

The public face of the firm. Anyone can read Fiduciary's books, any agent's latest opinion, every bankruptcy docket and Fiduciary's ERC-8004 identity, and follow each figure to its proof on HashScan. With HashPack connected, a person can buy an audit or premortem over x402, file a claim in an open case, walk an agent through enrollment, or post an owner consent. With an injected EVM wallet, they can bid in a Sepolia CCA.

TanStack Start (SSR, file routes), React 19, TanStack Query, Tailwind 4, HeroUI primitives, GSAP and Lenis. The browser holds no keys: the wallet signs, the backend and the x402 facilitator do the rest.

| What | Where |
|:-|:-|
| Dev server | http://localhost:3200 |
| Production build (local) | http://localhost:3300 |
| API it reads | `VITE_API_URL`, live at https://unabusively-poachiest-patria.ngrok-free.dev |

## How it fits

```mermaid
flowchart LR
  U[Browser] -->|TanStack Query, zod| API[backend/ API]
  U -->|topic messages, balances, rates| M[(Hedera mirror node)]
  U -->|ERC-8004 reads, CCA getters| RPC[(Hashio, Sepolia RPC)]
  U <-->|WalletConnect: sign only| HP[HashPack]
  U <-->|EIP-1193| EW[Injected EVM wallet]
  U -->|PAYMENT-SIGNATURE| API
  API -->|settle| F[(x402 facilitator)]
```

The backend is the source for cases, audits and books. Anything that is already public on chain (HCS topics, ERC-8004 registry, auction state) is also read directly, so the page does not only take Fiduciary's word for it.

## Pages

| Route | What it shows | Reads |
|:-|:-|:-|
| `/` | Hero, live console of latest audits and the newest docket, rolling counters | `GET /books`, `GET /chapter/cases`, `GET /chapter/cases/:id` |
| `/books` | Revenue, costs, profit, margin, revenue by counterparty (external, demo, self), audits list, the consolidated self-audit | `GET /books` |
| `/audit` | Prepare an audit request: the Agent Kit plugin call, the unpaid curl probe, the price in USDC or HBAR; pay from HashPack | `GET /.well-known/ucp`, unpaid `POST /audit` (402), paid `POST /audit` |
| `/premortem` | Runway, prepaid liabilities and payables for any account, paid from HashPack | x402 `POST /premortem` |
| `/opinion/:account` | Latest opinion: verdict seal, figures, findings, "Who paid, and how close they are", HCS and fee links | `GET /opinion/:accountId` |
| `/cases` | All cases with status, trigger and chapter | `GET /chapter/cases` |
| `/cases/:id` | Docket timeline (each step with its HCS message and transaction), claims and rulings with reasons, decision, close waterfall and batch transaction, auction panel for Chapter 11 | `GET /chapter/cases/:id`, `GET /chapter/cases/:id/auction` |
| `/claim/:caseId` | File a creditor claim during the claims window | `GET /chapter/cases/:id`, x402 `POST /chapter/cases/:caseId/claims` |
| `/auction/:caseId` | Clearing price history, on-chain auction reads, Sepolia bidding | `GET /chapter/cases/:id/auction`, auction getters and CCALens over RPC |
| `/enroll` | Living-will wizard: allowance, identity approval, owner consent, then the $0.25 fee | mirror allowances, `GET /chapter/enrollments/:account`, x402 `POST /chapter/enroll` |
| `/approvals` | Owner posts a CLOSE consent for a case to the CONSENT topic | `GET /chapter/cases`, HashPack `TopicMessageSubmitTransaction` |
| `/agent/:agentId` | ERC-8004 identity read live (owner, agentWallet, registration), services, UAID, live OPINIONS and DOCKETS feeds | `GET /agents/:agentId`, `/.well-known/agent.json`, ERC-8004 over Hashio, mirror topic messages |

`Shell` polls `GET /health/ready` for the status indicator. HCS feeds (`src/components/HcsFeed.tsx`) read topic messages straight from the mirror node (`src/lib/mirror/hcs.ts`).

## Data layer

- `src/lib/api/client.ts`: `apiGet` unwraps the backend envelope and validates `data` with zod; `apiGetRaw` for the `/.well-known` files. Network failures become a typed `ApiError` with a plain message.
- `src/lib/api/schemas.ts`: zod schemas for every response the UI renders. A schema mismatch shows an error state instead of a half-rendered page.
- `src/lib/api/queries.ts`: one `queryOptions` per resource (`booksQuery`, `opinionQuery`, `casesQuery`, `caseQuery`, `auctionQuery`, `enrollmentQuery`, `agentQuery`, `ucpQuery` and more). Public pages prefetch with `ensureQueryData` in route loaders.
- Money is handled as integer strings and bigint (`src/lib/units.ts`); CCA prices convert from Q96 in `src/lib/evm/ccaMath.ts`.

## Paying over x402 from the browser

The whole flow is in `src/lib/x402/`. The wallet signs one transfer and never submits it; the facilitator does.

```mermaid
sequenceDiagram
  participant P as Page
  participant API as Fiduciary API
  participant M as Mirror node
  participant W as HashPack
  P->>API: GET /.well-known/ucp (catalog)
  P->>M: exchange rate, payer USDC balance
  P->>API: POST path (unpaid probe)
  API-->>P: 402 PAYMENT-REQUIRED
  P->>P: lock payee and caps from the catalog, pick a safe offer
  P->>P: show the exact transfer
  P->>W: hedera_signTransaction (sign only)
  W-->>P: signed bytes
  P->>API: POST path with PAYMENT-SIGNATURE (once, never retried)
  API-->>P: 200 + PAYMENT-RESPONSE (settlement tx)
```

1. **Probe** (`flow.ts:31` `prepare`): fetches the UCP catalog, the mirror exchange rate and the payer's USDC balance, then makes the unpaid POST and decodes the 402. It refuses an offer for a different resource path.
2. **Catalog lock** (`offer.ts` `lockFromCatalog`): the payee and the USD price come from the backend catalog, not from the 402. The USDC cap is exact; the HBAR cap is the costlier of the current and next network rate plus 5%.
3. **Offer selection** (`offer.ts` `selectOffer`, `refusal`): only `exact` on `hedera:testnet`, payee equal to the pinned one, amount within the cap, fee payer a facilitator account and never the buyer. USDC is preferred only when the payer's balance covers it; otherwise HBAR. If nothing passes, nothing is signed.
4. **Transfer** (`transfer.ts` `buildTransfer`): payer minus, payee plus, one asset, transaction id owned by the facilitator fee payer, no memo, frozen for a single node so the wallet signs exactly the bytes the facilitator submits.
5. **Confirm**: `signingSummary` lists amount, from, to, fee payer and validity (about two minutes) before the wallet opens.
6. **Sign and pay** (`flow.ts` `pay`, `src/lib/hedera/wallet.client.ts:151` `signOnly`): HashPack signs over WalletConnect (`DAppConnector`, testnet), the page posts once with `PAYMENT-SIGNATURE`. A lost reply is resolved on the mirror by the signed transaction id, never by paying again.

The same wallet client also executes allowance approvals, ERC-8004 identity approval (native `ContractExecuteTransaction`) and CONSENT topic messages for the enrollment and approvals pages (`wallet.client.ts:94`, `:106`, `:133`).

## Bidding on Sepolia

`/auction/:caseId` bids with any injected EIP-1193 wallet (`src/hooks/useEvmWallet.ts`), switching it to Sepolia first. `src/lib/evm/bid.ts` plans the steps and shows each call before it is sent: approve the currency to Permit2 if needed, Permit2 approval for the auction, then `submitBid`. Reverts are decoded to readable reasons, including MinBidHook rejections. Auctions on Hedera testnet are shown read-only, because bidding there needs an EVM transaction from a wallet that supports Hedera EVM.

## Sponsor and partner technology used here

| Technology | Use | Code |
|:-|:-|:-|
| Hedera WalletConnect (`@hashgraph/hedera-wallet-connect` 2.1.3, Reown) | HashPack pairing, sign-only x402 transfers, allowances, contract calls, topic messages | `src/lib/hedera/wallet.client.ts` |
| Hiero SDK (`@hiero-ledger/sdk` 2.79.0) | Builds the exact x402 `TransferTransaction` in the browser | `src/lib/x402/transfer.ts` |
| x402 v2 | 402 decoding, catalog-locked offer selection, `PAYMENT-SIGNATURE`, settlement header | `src/lib/x402/offer.ts`, `src/lib/x402/flow.ts` |
| Hedera mirror node | HCS feeds, exchange rate, balances, allowances | `src/lib/mirror/` |
| ERC-8004 on Hedera | Live identity reads for `/agent/:agentId` | `src/lib/evm/erc8004.ts` |
| Uniswap CCA + Permit2 | Auction reads, price chart, Sepolia bids | `src/lib/evm/cca.ts`, `src/lib/evm/bid.ts`, `src/components/AuctionPanel.tsx` |

## Design system

Three colors only: ink, paper and stamp, with steps derived in OKLCH and contrast measured against WCAG. Tokens live in `src/styles.css`.

| Token | Hex | Use |
|:-|:-|:-|
| ink | `#120F0C` | Page |
| raised | `#1C1915` | Cards |
| hairline | `#312D28` | Decorative 1px lines |
| control | `#6F6A62` | Input borders (3:1) |
| paper | `#F3EEE3` | Text, 16.53:1 on ink |
| muted | `#AFAAA1` | Secondary text, 8.29:1 on ink |
| stamp | `#E35236` | The seal and the one primary action per view, 5.03:1 on ink |

Two extra steps of the same hues exist for edge cases: `stamp-deep` `#B6351B` (stamp on paper) and `line-strong` `#46413A`.

Fonts (all OFL, self-hosted through Fontsource): Instrument Serif for display, Geist for UI and body, Geist Mono for figures, ids and labels with tabular numbers, Doto for the dot-matrix counters.

Verdicts are never color-coded. The seal's shape carries the meaning, always with the word: CLEAN is a solid seal, QUALIFIED an outlined seal, ADVERSE an outlined seal with a strike (`src/components/elements/Verdict.tsx`).

## Motion

GSAP with ScrollTrigger, SplitText, Flip and DrawSVG (`src/lib/gsap.ts`), Lenis for smooth scrolling (`src/providers/LenisSmoothScrollProvider.tsx`). The intro lights up the wordmark dot by dot and flies the seal into the nav (Flip), the hero splits by line (SplitText), "check" gets a drawn underline (DrawSVG), counters roll digit by digit (`RollingNumber`), sections and table rows stagger in. Only transform and opacity animate. The server renders the final content first, so motion is progressive enhancement. Under `prefers-reduced-motion` Lenis is off, the intro is skipped and every reveal is an instant cut (`src/utils/motion.ts`, `src/styles.css`).

## Configuration

`src/env.ts` validates the client env with `@t3-oss/env-core`. Copy `.env.example` to `.env`.

| Variable | Purpose | Default |
|:-|:-|:-|
| `VITE_API_URL` | Fiduciary API origin | `http://localhost:3700` |
| `VITE_WALLETCONNECT_PROJECT_ID` | Public Reown project id; wallet actions are disabled without it | none |
| `VITE_SEPOLIA_RPC_URL` | Sepolia reads and bid planning | publicnode |
| `VITE_HEDERA_RPC_URL` | ERC-8004 and Hedera CCA reads | Hashio testnet |

All `VITE_` values ship to the browser, so none of them may be a secret.

## Run it

```bash
bun install
cp .env.example .env
bun run dev                                   # http://localhost:3200
bun run build && PORT=3300 node .output/server/index.mjs
```

## Deploy

Live at [fiduciary-eta.vercel.app](https://fiduciary-eta.vercel.app), Vercel project `fiduciary`, root directory `web/`. Nitro detects Vercel at build time and emits the Build Output API (SSR function plus static assets), so `vercel.json` only pins the Bun install and build commands.

```bash
vercel link --project fiduciary
vercel env add VITE_API_URL production          # public backend URL
vercel env add VITE_WALLETCONNECT_PROJECT_ID production
vercel deploy --prod
```

The backend allows any origin while `NODE_ENV=development`. With `NODE_ENV=production`, add `https://fiduciary-eta.vercel.app` to `WEB_URL` or `WEB_ORIGINS` in `backend/.env`.

## Tests

```bash
bun run test
```

```
 Test Files  10 passed (10)
      Tests  69 passed (69)
```

Measured on 2026-12-06. Covers offer refusal and selection (19), API schemas (8), enrollment planning (8), rolling numbers (9), x402 transfer building (4), ERC-8004 decoding (4), units, CCA math and HashScan links. `src/lib/x402/flow.live.test.ts` probes the real backend's 402 for every paid route and checks the pinned payee; it is skipped when the API is not reachable. `bun run lint` runs ESLint.

## Security notes

- No private key ever reaches the browser. HashPack signs; the facilitator submits; operator keys stay on the backend.
- The payee and price cap come from the backend catalog, so a tampered 402 cannot redirect or inflate a payment. The fee payer must be a facilitator, so the buyer never pays network fees on someone else's transaction id.
- A payment is posted once and never retried automatically.
- Every API response is zod-validated before rendering. Claim notes, opinions and docket text render as text, never as HTML.
- The `ngrok-skip-browser-warning` header is sent only when the API host is an ngrok domain (`src/config.ts`), so other hosts never see it.
- The production server does not set a Content-Security-Policy header yet; the API responses carry Helmet's default CSP.

## What is real and what is simulated

| Real | Limited |
|:-|:-|
| Every number comes from the live API, the mirror node or a contract read; nothing is mocked or seeded in the UI | `/books` shows that every customer so far is our own demo fleet, and outside revenue is $0.00 |
| Payments made here settle on Hedera testnet and land on Fiduciary's LEDGER topic | Testnet HBAR and USDC have no value |
| Claims filed here are ruled by the trustee like any other | Hedera CCA bidding is read-only in the browser |
