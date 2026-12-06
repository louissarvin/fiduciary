# AGENTS.md

Notes for AI reviewers and coding agents working in this repo. Human overview: [README.md](README.md).

Fiduciary runs on **Hedera testnet and Ethereum Sepolia only**. The backend refuses to start unless `HEDERA_NETWORK=testnet`. Nothing here touches mainnet.

## Layout

| Path | Language | Tests |
|-|-|-|
| `backend/` | TypeScript on Bun, Fastify 5, Prisma 7, Postgres | `bun test` |
| `web/` | TanStack Start, React 19, Vitest | `bunx vitest run` |
| `contracts/` | Solidity 0.8.26, Foundry, Soldeer deps | `forge test` |
| `demo-agent/` | TypeScript on Bun, `bun:sqlite` | `bun test` |
| `agent-kit-plugin/` | TypeScript, Hedera Agent Kit 4 plugin | `bun test` |

## Commands that need no secrets

Run each from the repo root. Expected tails were measured on 2026-12-06.

```bash
cd backend && bun install && bun test
```
```
 748 pass
 10 skip
 0 fail
Ran 758 tests across 57 files.
```
The 10 skips are `src/modules/settlement/cca.fork.test.ts`, which runs only when `FORK_RPC_URL` points at a Sepolia fork. Two structured warn and error log lines about x402 settle amounts print during the run; they come from tests of the failure path and are expected.

```bash
cd web && bun install && bunx vitest run
```
```
 Test Files  10 passed (10)
      Tests  69 passed (69)
```
`src/lib/x402/flow.live.test.ts` needs the backend on `http://localhost:3700`; it skips itself when the backend is down, so the count drops by one.

```bash
cd contracts && forge soldeer install && forge build && forge test
```
```
Ran 8 test suites ...: 36 tests passed, 0 failed, 2 skipped (38 total tests)
```
The 2 skips are `test/AuctionLifecycle.fork.t.sol` and `test/MinBidHook.fork.t.sol`, which run only when `SEPOLIA_RPC_URL` is set. CI excludes fork tests by path.

```bash
cd demo-agent && bun install && bun test
```
```
 35 pass
 0 fail
Ran 35 tests across 5 files.
```

```bash
cd agent-kit-plugin && bun install && bun test
```
```
 47 pass
 0 fail
Ran 47 tests across 5 files.
```

Typecheck: `bun run typecheck` in `backend/`, `demo-agent/` and `agent-kit-plugin/`. CI (`.github/workflows/ci.yml`) runs install, typecheck and tests for each package with no secrets.

Read-only checks against the live system (no keys) are in [README.md, Try it in two minutes](README.md#try-it-in-two-minutes). The Hedera mirror node (`https://testnet.mirrornode.hedera.com/api/v1`) is public and is the source of truth for every on-chain claim.

## What needs secrets

| Task | Needs |
|-|-|
| Run the backend (`bun run dev` in `backend/`) | `backend/.env`: `AUDITOR_ACCOUNT_ID`, `AUDITOR_PRIVATE_KEY`, `TRUSTEE_ACCOUNT_ID`, `TRUSTEE_PRIVATE_KEY`, `GROQ_API_KEY`, `DATABASE_URL`, `JWT_SECRET`, HCS topic ids, `FIDUCIARY_AGENT_ID`. Template: `backend/.env.example` |
| Apply migrations | `DATABASE_URL`; use `bun run db:deploy`, never `db:migrate` (that is `prisma migrate dev`) and never a reset |
| Create HCS topics | Operator keys; `bun run topics`. Only for a fresh deployment: live topic ids are in the README |
| Admin routes (`/chapter/cases/:id/decide`, `/close`, `/auction`, `petition-check`) | HS256 JWT from `bun run admin-token` (uses `JWT_SECRET`) |
| Live model evals (`bun backend/evals/run.ts`) | `GROQ_API_KEY`. The offline echo check runs inside `bun test` |
| Fork tests | `FORK_RPC_URL` (backend), `SEPOLIA_RPC_URL` (contracts) |
| Demo agent, live cases, CCA scripts | Per-instance keys in `demo-agent/instances/<desk>/.env` and backend keys. Recipe: [docs/DEMO.md](docs/DEMO.md) Part 1 |
| Web wallet flows | `VITE_WALLETCONNECT_PROJECT_ID` in `web/.env` and a HashPack testnet account |

Keys live only in gitignored `.env` files. Never print, log, commit or paste them into prompts.

## Invariants

Breaking any of these is a bug, whatever the tests say.

- **Code sets the bounds, the model decides inside them.** Waterfall order (FEE, CUSTOMER, SUPPLIER, SUBORDINATED, OWNER), the 5% trustee fee capped at $100, claim caps, the chapter choice (`ruleChapter` in `backend/src/modules/chapter/guardrails.ts`) and the audit opinion (`backend/src/modules/audit/opinion.ts`) are plain code. Model values that disagree are overwritten and logged as overrides.
- **Public record first.** A RULING or DECISION is posted to the DOCKETS topic before the database row changes, and before any money moves.
- **Closes are atomic.** Every payout of a case is one HIP-551 `BatchTransaction`. The ERC-8004 identity transfer, if any, is the last inner and is preflighted with `eth_call` as the trustee.
- **Estates accept credits only from the trustee** (`receiverSigRequired`).
- **Closes above `CONSENT_THRESHOLD_USD_MICRO` ($50 default) wait for the owner's CONSENT message** matching the request hash.
- **AUDITOR and TRUSTEE stay separate identities.** ERC-8004 rejects feedback from an address the agent approved, and the trustee is approved on enrolled agents.
- **Fiduciary's ERC-8004 agent is 245.** Never mint another; `scripts/register-identity.ts` is idempotent.
- **Outside revenue is reported honestly.** Payers that are ours (operators, `DEMO_ACCOUNTS`, Haiku Desk, and accounts they created or first funded) are labelled `demo`. Do not relabel them to raise `externalAudits`.
- **x402 clients pin payee, fee payer, asset and price cap** before signing. A rejected request (any 4xx) must never settle.
- **Test buys are https only** through `guardedFetch` (pinned IP, no redirects, 10 s, 256 KB) and capped at $0.10.
- **Untrusted text is data.** Claimant notes and ledger entry text are fenced, trimmed to 300 characters, and never count as evidence.
- **Raw SQL uses UTC.** The DB session time zone is Asia/Jakarta and timestamp columns have no zone: write `now() AT TIME ZONE 'UTC'`.
- **The public URL is fixed.** `PUBLIC_URL`, the ERC-8004 registration and feedback URIs all point at `https://unabusively-poachiest-patria.ngrok-free.dev`. Changing it means re-running `register-identity.ts` and `publish-profile.ts`.

## Where to look

| Question | File |
|-|-|
| How an audit works | `backend/src/modules/audit/pipeline.ts`, `books.ts`, `graph.ts`, `patterns.ts`, `opinion.ts` |
| How a case moves | `backend/src/modules/chapter/cases.ts`, `watch.ts`, `rulings.ts`, `decision.ts` |
| How money moves | `backend/src/modules/settlement/waterfall.ts`, `batch.ts`, `close.ts`, `cca.ts` |
| Paid routes and prices | `backend/src/lib/x402/server.ts` |
| Where the model is used and how it is bounded | [AI_USAGE.md](AI_USAGE.md) |
| What surprised us in the sponsor stacks | [FEEDBACK.md](FEEDBACK.md) |

## Ground rules for agents

- Read the official docs before changing an integration; versions are pinned in each `package.json`.
- Do not run destructive Prisma commands. Schema changes ship as migrations that the user applies.
- Do not commit, push or post anywhere. People do that.
- Do not invent numbers. Live figures come from `/books`, the mirror node, or the run records in `backend/scripts/out/`.
