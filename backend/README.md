# Fiduciary backend

The API, the workers and the operator keys. Everything Fiduciary does on chain happens here: it sells audits and filings over x402, reads agents' books from the Hedera mirror node, writes opinions and dockets to HCS, takes an insolvent agent's funds into an estate through a pre-signed allowance, rules on claims with Groq under code guardrails, runs a Uniswap CCA for Chapter 11, and pays every creditor in one HIP-551 atomic batch.

Bun, Fastify 5, Prisma 7 on Postgres, node-cron workers. Hedera testnet and Sepolia only: the process exits at startup unless `HEDERA_NETWORK=testnet` (`src/config/main-config.ts:21`).

| What | Where |
|:-|:-|
| Public API (laptop + ngrok) | https://unabusively-poachiest-patria.ngrok-free.dev |
| Local | http://127.0.0.1:3700 |
| Operators | AUDITOR `0.0.10349659` (earns audit and premortem fees, posts opinions), TRUSTEE `0.0.10349667` (earns enrollment and claim fees, runs cases, signs the close) |
| Fiduciary's ERC-8004 identity | agent `245` on the Hedera testnet IdentityRegistry, owner AUDITOR |

## How it fits

```mermaid
flowchart LR
  subgraph Clients
    W[web/ browser + HashPack]
    P[agent-kit-plugin/]
    D[demo-agent/ Haiku Desk]
  end
  subgraph Backend
    X[x402 middleware<br/>src/lib/x402/server.ts]
    A[audit]
    C[chapter]
    S[settlement]
    B[books]
    R[discovery + reputation]
    WK[workers]
  end
  F[(x402 facilitators<br/>Blocky402, x402.org)]
  M[(Hedera mirror node)]
  H[(HCS topics)]
  E[(ERC-8004 registries<br/>Chainlink HBAR/USD)]
  U[(Uniswap CCA<br/>Sepolia or Hedera)]
  G[(Groq gpt-oss-120b)]
  W & P & D -->|402, PAYMENT-SIGNATURE| X
  X <-->|verify, settle| F
  X --> A & C
  A & C & S & B --> M
  A & C & S & B --> H
  A --> E
  C --> G
  A --> G
  S --> U
  S -->|HIP-551 batch| H
  WK --> A & C & S & B
```

A paid route works in two phases. The handler validates the request, writes a `PENDING_PAYMENT` row and returns 2xx; only then does the facilitator settle, and `onAfterSettle` promotes the row (`src/lib/x402/server.ts:63`). Any 4xx cancels settlement, so a rejected request costs the caller nothing.

## Modules

| Module | Job | Key files |
|:-|:-|:-|
| `audit` | Paid audit: real books from the mirror, ledger reconciliation (rules, then Groq for leftovers), funding graph, relatedness scoring, patterns, optional test buy, opinion, publication | `pipeline.ts`, `ledger.ts`, `graph.ts`, `relatedness.ts`, `scoring.ts`, `patterns.ts`, `testBuy.ts`, `opinion.ts`, `publish.ts`, `worker.ts` |
| `books` | Fiduciary's own P&L from its LEDGER topic, revenue by counterparty, daily consolidated self-audit, network impact counters | `ledger.ts`, `selfAudit.ts`, `audits.ts`, `impact.ts`, `worker.ts` |
| `chapter` | Enrollment checks, heartbeat watch, NOTICE and grace, triggers, estate and turnover, claims, AI rulings and decision with guardrails, premortem | `enroll.ts`, `watch.ts`, `policy.ts`, `cases.ts`, `estate.ts`, `rulings.ts`, `decision.ts`, `guardrails.ts`, `docket.ts`, `consents.ts`, `premortem.ts` |
| `ledger-fold` | Folds an agent's `fiduciary.ledger/1` topic into prepaid credit, payables and cash, with a resumable cursor | `fold.ts`, `schema.ts`, `cursor.ts` |
| `settlement` | Waterfall, HIP-551 close, owner consent for large closes, ERC-8004 identity transfer to the successor, CCA create/checkpoint/settle on Sepolia or Hedera | `waterfall.ts`, `batch.ts`, `close.ts`, `consent.ts`, `successor.ts`, `auction.ts`, `cca.ts`, `cca-chain.ts`, `cca-params.ts`, `workers.ts` |
| `reputation` | Immutable ERC-8004 feedback files served at `/feedback/:auditId.json` | `file.ts`, `store.ts`, `routes.ts` |
| `discovery` | `/.well-known` files, ERC-8004 registration file, HCS-14 UAID, HCS-11 profile, HCS-1 encoder, UCP profile | `identity.ts`, `uaid.ts`, `hcs1.ts`, `ucp.ts`, `routes.ts` |
| `ops` | Readiness probes and the active auction config | `readiness.ts`, `routes.ts` |
| `web` | ERC-8004 agent view for the web app, cached per id | `agents.ts`, `routes.ts` |

Shared code lives in `src/lib`: `hedera/` (operators, HCS publish, mirror client, AUDIT_TRAIL publisher, scan cursors, tx id forms), `evm/` (viem clients, ERC-8004 calls), `x402/` (seller and the pinned buyer used for test buys and paidcheck), `ai/groq.ts`, `pricing.ts`.

## Endpoints

All JSON responses use the envelope `{ success, error: { code, message } | null, data }`. Prices are list prices in USD; every paid route offers USDC and the HBAR equivalent at the hourly network rate. More response shapes: `docs/web-api.md`.

| Method | Path | Access | Price | Pays to |
|:-|:-|:-|:-|:-|
| POST | `/audit` | x402 | $1.00 | AUDITOR |
| POST | `/premortem` | x402 | $0.05 | AUDITOR |
| POST | `/chapter/enroll` | x402 | $0.25 | TRUSTEE |
| POST | `/chapter/cases/:caseId/claims` | x402 | $0.02 | TRUSTEE |
| GET | `/audit/:id` | free | | |
| POST | `/audit/:id/feedback` | free, 5/min per IP prefix | | |
| GET | `/opinion/:accountId` | free | | |
| GET | `/audits` | free | | |
| GET | `/books` | free | | |
| GET | `/chapter/enrollments/:account` | free | | |
| GET | `/chapter/cases` | free | | |
| GET | `/chapter/cases/:id` | free (3 s cache) | | |
| GET | `/chapter/cases/:id/auction` | free | | |
| GET | `/chapter/cases/:id/waterfall` | free, 20/min | | |
| POST | `/chapter/cases/:id/decide` | admin JWT | | |
| POST | `/chapter/cases/:id/petition-check` | admin JWT | | |
| POST | `/chapter/cases/:id/close` | admin JWT | | |
| POST | `/chapter/cases/:id/auction` | admin JWT | | |
| GET | `/agents/:agentId` | free, 30/min | | |
| GET | `/feedback/:auditId.json` | free | | |
| GET | `/.well-known/ucp`, `/.well-known/agent.json`, `/.well-known/agent-registration.json`, `/agent-image.svg` | free | | |
| GET | `/health` | free, unlimited | | |
| GET | `/health/ready` | free, 30/min | | |

Admin routes take `Authorization: Bearer <jwt>` (HS256, `sub: admin`, `aud: fiduciary`), minted locally with `bun run admin-token`. Global limit is 120 requests a minute; paid POSTs are limited to 30 a minute before the x402 hook runs (`src/app.ts:71`).

Try the 402 without keys:

```bash
curl -si -X POST http://127.0.0.1:3700/audit -H 'content-type: application/json' -d '{"accountId":"0.0.10349677"}' | grep -iE '^HTTP|^payment-required' | cut -c1-60
```

```
HTTP/1.1 402 Payment Required
payment-required: eyJ4NDAyVmVyc2lvbiI6MiwiZXJyb3IiOiJQYXltZW
```

Decoded, the header offers two `exact` requirements on `hedera:testnet` to `0.0.10349659`: `1000000` of USDC `0.0.429274`, or the HBAR equivalent in tinybar, with `extra.feePayer` set to the facilitator.

## Sponsor and partner technology used here

### Hedera

| Feature | What we do with it | Code |
|:-|:-|:-|
| x402 seller (`@x402/fastify`, `@x402/hedera` 2.33.0) | Four paid routes, USDC and HBAR offers, settle-after-handler, payment rows keyed by sha256 of the signed payload | `src/lib/x402/server.ts:50` (offers), `:63` (facilitators, settle hooks), `:205` (route config), `src/app.ts:78` |
| Two facilitators | Blocky402 testnet primary, x402.org fallback (`X402_FACILITATOR_URL`, `X402_FALLBACK_FACILITATOR_URL`) | `src/lib/x402/server.ts:64`, `src/config/main-config.ts:64` |
| x402 Bazaar discovery | Every paid route declares input and output schemas, only when `PUBLIC_URL` is https | `src/lib/x402/server.ts:91`, `:219` |
| x402 buyer | Pinned payee and cap: audit test buys (max $0.10, SSRF-guarded) and the paidcheck liveness call | `src/lib/x402/client.ts:66`, `src/modules/audit/testBuy.ts:23` |
| HCS | Seven topics (below); messages under 1024 bytes, publish with submit keys | `src/lib/hedera/hcs.ts:16`, `src/modules/chapter/docket.ts:15` |
| HTS / crypto allowances | Enrollment requires a dormant HBAR (and optional USDC) allowance to TRUSTEE; it is the estate's claim on the agent's funds | `src/modules/chapter/enroll.ts:32`, `:89` |
| Approved transfers | Turnover pulls the agent's funds into the estate with `addApprovedHbarTransfer` / `addApprovedTokenTransfer`, TRUSTEE paying | `src/modules/chapter/estate.ts:35` |
| Estate accounts | One per case, TRUSTEE key, `receiverSignatureRequired` so dust cannot grief the waterfall, unlimited auto-association | `src/modules/chapter/estate.ts:18` |
| HIP-551 atomic batch | The whole close in one `BatchTransaction`: fee, creditors by class, owner, then the ERC-8004 transfer as the last inner; checked against the 50 inner and byte limits | `src/modules/settlement/batch.ts:125`, `:144`, `src/modules/settlement/close.ts:472` |
| Mirror node | Books, funding graph, allowance checks, tie-out, receipts fallback, exchange rate | `src/lib/hedera/mirror.ts` |
| ERC-8004 on Hedera | Reads owner, approval and agentWallet at enrollment; `giveFeedback` after each audit with a keccak256-hashed feedback file; identity NFT to the CCA winner at close | `src/lib/evm/erc8004.ts:34`, `:54`, `src/modules/reputation/file.ts:35`, `src/modules/audit/pipeline.ts:183` |
| HCS-11 / HCS-1 / HCS-14 | Profile inscribed as an HCS-1 file and linked from AUDITOR's account memo; UAID derived locally to match `@hashgraphonline/standards-sdk` | `src/modules/discovery/hcs1.ts:23`, `src/modules/discovery/identity.ts:101`, `src/modules/discovery/uaid.ts:39` |
| Agent Kit `HcsAuditTrailHook` format | Our own on-chain actions logged to AUDIT_TRAIL, fire and forget, flushed on shutdown | `src/lib/hedera/auditTrail.ts:148` |
| Chainlink HBAR/USD (Hedera testnet) | Values HBAR in estates, books and premortems; falls back to the mirror network rate if older than 26 h | `src/lib/pricing.ts:9` |

### Uniswap

| Feature | What we do with it | Code |
|:-|:-|:-|
| CCA v2.1.0 factory `0x000000001F26a0044BaA66024e7b6599c61963F8`, CCALens, Permit2 | Chapter 11 sells 100 SuccessorShares in a continuous clearing auction; the clearing price values the business | `src/modules/settlement/cca.ts:255` (create), `:418` (checkpoint), `:496` (settle), `:927` (bid) |
| Chain profiles | Sepolia (Circle USDC) by default, or Hedera testnet with an explicit currency (`CCA_CHAIN=hedera`); factory and lens replayed at the canonical addresses on Hedera | `src/modules/settlement/cca-chain.ts:31`, `:48`, `:182` |
| Validation hook | `MinBidHook` is required and verified before create (interface, `requireEoaOwner`, minimum in currency decimals) | `src/modules/settlement/cca.ts:865` |
| Winner and proceeds | Winner from `BidExited` logs (not `bids(id).tokensFilled`), majority holder only; proceeds net of protocol fee from `CurrencySwept`; Hedera auctions need an auto-associating factory for HTS USDC | `src/modules/settlement/cca-params.ts:201`, `src/modules/settlement/auction.ts:290`, `:329` |

### Groq (AI)

`openai/gpt-oss-120b` through the OpenAI SDK with strict `json_schema` output (`src/lib/ai/groq.ts:73`), zod schemas converted with `z.toJSONSchema(..., { target: 'draft-7' })`, temperature 0, calls serialized for the free tier, one retry on validation failure, 429s waited out. Three uses:

| Call | Schema | Code |
|:-|:-|:-|
| Ledger reconciliation of entries the rules could not match | `LlmReconciliation` | `src/modules/audit/ledger.ts:292` |
| One ruling per claim | `RulingSchema` | `src/modules/chapter/rulings.ts:143` |
| Chapter 7/11 decision narrative | `DecisionSchema` | `src/modules/chapter/decision.ts:230` |

The model explains; code decides. `src/modules/chapter/guardrails.ts` enforces:

- Every cited transaction must exist on the mirror and involve the claimant or agent, or the ruling is rejected and retried (`guardrails.ts:72`).
- Allowed amounts are capped by the claim, then by class: customers by unused prepaid credit from the agent's ledger, suppliers by ledger payables plus cited transfers they paid (`guardrails.ts:52`).
- A claimant with relatedness score 80 or more is forced to SUBORDINATED. The verdict follows the amount, never the reverse.
- The chapter is a rule, not a model choice: Chapter 11 only with a live endpoint (a delivered paid test buy), independent revenue, and going-concern value of at least $1.00; otherwise Chapter 7 (`guardrails.ts:125`). Supply is fixed at 100 shares and the floor can never exceed the going concern (`guardrails.ts:142`).
- If the model fails twice on an admin-forced close, a rule-only ruling uses the debtor's own ledger as the ceiling (`guardrails.ts:174`).
- Claim notes are wrapped as untrusted text (`rulings.ts:33`); third-party liveness text is stored but never sent to the model (`decision.ts:123`).

Spec evals: `bun evals/run.ts` runs 10 claims and 3 decisions through the real `adjudicate()` and `decide()` with Groq. The stored run (`evals/results.json`, 2026-12-04) passed 39 of 39 over 3 runs.

### Third parties

paidcheck.dev (`LIVENESS_CHECK_URL`): a paid x402 call that reads the debtor endpoint's 402 and checks its payee binding, capped at 5 cents, informational only. The chapter rule uses our own test buy (`src/modules/chapter/decision.ts:101`).

## Chapter lifecycle

```mermaid
stateDiagram-v2
  [*] --> ACTIVE: POST /chapter/enroll settles
  ACTIVE --> NOTICE: 3 missed heartbeats
  NOTICE --> ACTIVE: heartbeat within NOTICE_GRACE_SEC
  ACTIVE --> CLAIMS: INSOLVENT, VOLUNTARY (owner consent), REVOKED
  NOTICE --> CLAIMS: grace over and insolvent, or owner consents
  CLAIMS --> DECIDED: window closes, rulings, rule-based chapter
  DECIDED --> AUCTION: chapter 11
  AUCTION --> CLOSED: CCA settled, HIP-551 batch
  DECIDED --> CLOSED: chapter 7, HIP-551 batch
```

Opening a case creates the estate account and pulls the turnover in one step each, with tx ids generated before submit so a crash is resolved from the mirror (`src/modules/chapter/cases.ts:70`, `:128`). Time Fiduciary itself was down is not counted as agent silence (`src/modules/chapter/policy.ts:103`). Closes worth more than `CONSENT_THRESHOLD_USD_MICRO` ($50 default) wait for the agent owner's CONSENT message bound to the waterfall hash (`src/modules/settlement/close.ts:425`). The trustee fee is 5% of the estate, capped at $100 (`src/modules/settlement/waterfall.ts:40`).

## HCS topics

| Topic | Id | Submit key | Carries |
|:-|:-|:-|:-|
| LEDGER | `0.0.11716545` | AUDITOR | Fiduciary's own books, `fiduciary.ledger/1`: REVENUE, COST, EQUITY_IN |
| OPINIONS | `0.0.11716546` | AUDITOR | Audit opinions (paid and self-audits) |
| DOCKETS | `0.0.11716547` | TRUSTEE | `fiduciary.docket/1`: OPEN, TURNOVER, CLAIM, RULING, DECISION, AUCTION, CONSENT_REQUEST, CLOSE, NOTE, and pre-case NOTICE / NOTICE_LIFTED |
| HEARTBEATS | `0.0.11716548` | open | `{agent, seq, runwayHours}` from enrolled agents; payer must be the agent |
| CONSENT | `0.0.11716549` | open | Owner messages: ENROLL, PETITION, CLOSE; payer must be the ERC-8004 owner's account |
| AUDIT_TRAIL | `0.0.11727967` | AUDITOR | Our own on-chain actions, Agent Kit audit-trail format |
| HCS-11 profile | `0.0.11750436` | AUDITOR | HCS-1 file of the HCS-11 profile; AUDITOR's account memo is `hcs-11:hcs://1/0.0.11750436` |

Memos, submit keys and the AUDITOR memo were checked on the mirror node on 2026-12-06. None of the topics has an admin key. Open topics are scanned with a persisted cursor, so spam cannot stall the watcher.

## Workers

Started by `index.ts` unless `WORKERS_ENABLED=false`. Each runs single-flight with a lease, so restarts and overlaps are safe.

| Worker | Schedule | Job |
|:-|:-|:-|
| `auditQueue` | every 5 s | Claims queued audits and runs them |
| `auditFees` | every 2 min | Books HCS and ERC-8004 fees of finished audits |
| `chapter-triggers` | every minute | Heartbeats, NOTICE, triggers, opens cases |
| `chapter-docket` | every 30 s | Advances cases: claims window, rulings, decision |
| `settlement-auctioneer` | every minute at :15 | Creates, checkpoints and settles CCAs, snapshots price |
| `settlement-closer` | every minute at :45 | Builds and submits the HIP-551 close, finalizes |
| books retry | every 5 min | Republishes unbooked ledger rows older than 2 min |
| `booksImpact` | every 10 min | Network impact counters |
| self-audit | daily 03:17 UTC | Consolidated audit of AUDITOR + TRUSTEE |
| error log cleanup | hourly | Caps `ErrorLog` at 10,000 rows |

## Database

Prisma 7 with the `prisma-client` generator (`prisma/schema.prisma`, config in `prisma.config.ts`). Models: Payment, Origin, Audit, AuditFeedback, Enrollment, Case, Claim, Payout, DocketEvent, ScanCursor, LedgerFoldCursor, ConsentMessage, LedgerEntry, CcaSnapshot, ErrorLog. Eight migrations in `prisma/migrations`, from `20261203172749_init` to `20261205160000_audit_feedback_file`.

Apply migrations with `bun run db:deploy` (`prisma migrate deploy`). Never run `db:migrate` or `prisma migrate reset` against the live database: the first is `migrate dev` and can prompt a reset, the second deletes case history that HCS references.

The DB session runs in `Asia/Jakarta` and timestamp columns have no time zone, so raw SQL must use `now() AT TIME ZONE 'UTC'`.

## Run it

```bash
cp .env.example .env              # fill keys; names below
bun install
bun run db:generate
bun run db:deploy
bun run topics                    # once: creates the HCS topics and prints the env lines
bun run dev                       # or: bun start
```

Readiness, with the expected tail:

```bash
curl -s http://127.0.0.1:3700/health/ready | head -c 60
```

```
{"success":true,"error":null,"data":{"status":"ready","degrad
```

`status` is `ready`, `degraded` (a non-critical probe failed: Hedera RPC, Sepolia RPC, Groq, facilitator, HCS topics) or `not_ready` with HTTP 503 (database or mirror down). The body also reports the active auction chain, currency, hook and minimum bid.

### Configuration

Validated by zod in `src/config/main-config.ts`; on failure the process prints only the invalid names and exits. Empty values count as unset.

| Group | Variables |
|:-|:-|
| Server | `NODE_ENV`, `PORT`, `APP_PORT` (3700), `LOG_LEVEL`, `PUBLIC_URL`, `WEB_URL`, `WEB_ORIGINS`, `TRUST_PROXY`, `WORKERS_ENABLED` |
| Secrets | `DATABASE_URL`, `JWT_SECRET` (32+ chars), `AUDITOR_PRIVATE_KEY`, `TRUSTEE_PRIVATE_KEY`, `GROQ_API_KEY` |
| Hedera | `HEDERA_NETWORK` (must be `testnet`), `MIRROR_URL`, `HEDERA_RPC_URL`, `AUDITOR_ACCOUNT_ID`, `TRUSTEE_ACCOUNT_ID` |
| Topics and identity | `HCS_LEDGER_TOPIC_ID`, `HCS_OPINIONS_TOPIC_ID`, `HCS_DOCKETS_TOPIC_ID`, `HCS_HEARTBEATS_TOPIC_ID`, `HCS_CONSENT_TOPIC_ID`, `HCS_AUDIT_TRAIL_TOPIC_ID`, `HCS_PROFILE_TOPIC_ID`, `FIDUCIARY_AGENT_ID` |
| x402 | `X402_FACILITATOR_URL`, `X402_FALLBACK_FACILITATOR_URL` |
| AI | `GROQ_MODEL` |
| CCA | `SEPOLIA_RPC_URL`, `CCA_CHAIN`, `CCA_DURATION_MINUTES`, `CCA_VALIDATION_HOOK`, `CCA_MIN_BID_MICRO`, `CCA_HEDERA_CURRENCY`, `CCA_HEDERA_CURRENCY_KIND`, `CCA_HEDERA_GAS_BUDGET_HBAR`, `CCA_HEDERA_VALIDATION_HOOK` |
| Liveness | `LIVENESS_CHECK_URL`, `LIVENESS_CHECK_PAY_TO`, `LIVENESS_CHECK_CAP_CENTS` |
| Demo and pacing | `DEMO_ACCOUNTS`, `HAIKU_DESK_ACCOUNT_ID`, `HAIKU_OWNER_ACCOUNT_ID`, `NOTICE_GRACE_SEC` (86400), `CLAIMS_WINDOW_SEC` (600), `HEARTBEAT_EVERY_SEC` (600), `CONSENT_THRESHOLD_USD_MICRO` (50000000) |

### Docker

`Dockerfile` builds from a digest-pinned `oven/bun:1.4.5-slim`, installs with the frozen lockfile, runs `prisma generate` (no database needed at build), drops to the `bun` user and runs Bun as PID 1 so SIGTERM drains gracefully (25 s, `index.ts`). Migrations are a separate pre-deploy step with the same image. `.dockerignore` excludes every `.env` and `scripts/out`.

```bash
docker build -t fiduciary-backend .
docker run --env-file .env -p 3700:3700 fiduciary-backend
```

The live deployment is the laptop behind a fixed ngrok domain, with `TRUST_PROXY=loopback`.

## Scripts

Run from `backend/` with Bun. Scripts that sign read keys from `.env`; outputs with public ids and tx hashes land in `scripts/out/`.

| Script | What it does |
|:-|:-|
| `setup-topics.ts` | Creates the HCS topics, prints env lines; idempotent per variable |
| `admin-token.ts` | Prints a 12 h admin JWT |
| `register-identity.ts` | Registers Fiduciary's ERC-8004 agent (owner AUDITOR) or refreshes its agentURI; refuses to mint twice |
| `publish-profile.ts` | Inscribes the HCS-11 profile as an HCS-1 file and points AUDITOR's memo at it |
| `e2e-case.ts` | Full Chapter case for one demo desk, resumable with a checkpoint in `scripts/out/e2e-<desk>.json`; see `demo-agent/README.md` |
| `file-claim.ts` | Files a claim over real x402 (HBAR, payee locked to TRUSTEE) |
| `paid-audit-e2e.ts`, `audit-once.ts`, `self-audit.ts` | Paid audit end to end; one unpublished audit; self-audit on demand |
| `chapter-smoke.ts`, `batch-close-smoke.ts`, `batch-revert-smoke.ts` | Live Chapter smoke; live HIP-551 close with tiny amounts; forced inner failure proving the batch reverts |
| `cca-sepolia-run.ts`, `bid-auction.ts` | CCA end to end on Sepolia with the backend's own calls; Permit2 bid on a case auction |
| `cca-hedera-deploy.ts` | Replays the CCA factory and lens to their canonical addresses on Hedera testnet |
| `cca-hedera-run.ts`, `cca-hedera-smoke.ts` | Hedera CCA end to end with self-issued tUSD; smoke of the settlement worker's Hedera path |
| `cca-hedera-usdc-setup.ts`, `cca-hedera-usdc-auction.ts`, `cca-hedera-usdc-proof.ts` | Auto-associating deployer and USDC factory `0x380bc54F14dFa24B077a477b54cDA044936566e7`; a no-bid USDC CCA; the two-bidder USDC proof |
| `book-equity.ts`, `book-cca-gas.ts`, `book-usdc-auction.ts` | Books owner funding, operator-borne CCA gas (keyed by mirror tx id) and USDC proof legs to LEDGER, from mirror data |
| `refund-false-trigger-fee.ts` | One-off refund of a trustee fee taken on a false MISSED_HEARTBEATS case |
| `sync-artifacts.ts` | Copies the SuccessorShares ABI and bytecode from Foundry so the image needs no Foundry |
| `validation-log.ts` | Regenerates the local reply log of validation runs |

## Tests

```bash
bun test
```

```
 748 pass
 10 skip
 0 fail
Ran 758 tests across 57 files.
```

Measured on 2026-12-06. Includes property tests with fast-check (waterfall, close, guardrails, books, CCA math), the `scripts/e2e` state machine, and route tests through `buildApp()`. The skipped tests need a Sepolia fork or live keys. `bun run typecheck` runs `tsc`. CI runs both (`.github/workflows/ci.yml`).

## Security notes

- Keys only in `.env` (mode 600, gitignored); config errors print names, never values. Logs redact `authorization`, cookies and x402 payment headers (`src/app.ts:20`).
- Helmet on every response; CORS is an exact origin list in production (`WEB_URL` plus `WEB_ORIGINS`), with only the x402 headers and `ngrok-skip-browser-warning` allowed.
- `X-Forwarded-For` is honored only from `TRUST_PROXY` peers; rate-limit keys never come from raw client headers.
- x402 payments are single use: unique `Payment.txId`, serializable claim inserts, at most 5 claims per claimant, and the debtor cannot claim against itself.
- Test buys and endpoint checks resolve DNS once, refuse any non-unicast address and pin the resolved IP (`src/modules/audit/testBuy.ts:23`).
- Estates require TRUSTEE's signature to receive; the close pays only from what reached the estate; the identity transfer is preflighted and always the last inner.
- Bodies are capped at 64 KB, every route has a zod schema, errors never return stack traces.

## What is real and what is simulated

| Real, on testnet | Simulated or limited |
|:-|:-|
| x402 payments settled by Blocky402 and x402.org, booked on LEDGER | Every paying customer so far is our own demo fleet; `/books` reports outside revenue as $0.00 and says so |
| Audits from mirror data, opinions on HCS, ERC-8004 feedback | The consolidated self-audit is ADVERSE for related-party revenue, because all our buyers are ours |
| Four Chapter 7 cases closed by HIP-551 batches, for example case `cmxau88ec000418gqljvlsfnb`, batch `0.0.10349667-1796501564-088532677` (outer `ATOMICBATCH` and four inner transfers, all SUCCESS on the mirror) | No honest Chapter 11 yet: our scripted buyers are correctly scored as related, so going-concern value stays under $1.00 |
| CCA auctions created, bid and settled by this code on Sepolia and Hedera (`scripts/out/sepolia-cca-run.json`, `scripts/out/cca-hedera-usdc-proof.json`) | Those auctions were proof runs outside a case; the bidders were our own accounts |
| Groq rulings and decisions with code guardrails | Groq inference is off chain and not paid over x402 |
