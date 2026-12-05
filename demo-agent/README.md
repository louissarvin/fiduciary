# Haiku Desk

The demo agent that goes bankrupt in Fiduciary's demo. It sells haiku over x402 on Hedera testnet, keeps its books on its own HCS topic in `fiduciary.ledger/1`, sends heartbeats to Fiduciary, and files a petition when it can no longer cover what it owes.

It is built and operated by the Fiduciary team, which we disclose. It runs as a separate service with its own accounts, so in the demo it is a real counterparty. Its payments to Fiduciary are never counted as Fiduciary revenue.

## What it does

| Route | Price | Notes |
|-|-|-|
| `POST /haiku` `{topic}` | $0.05 (x402, USDC listed first, HBAR second) | One haiku from Groq. Booked as `REVENUE` after settlement |
| `GET /haiku?topic=` | $0.05 (x402) | Same sale for GET-only clients, such as Fiduciary's audit test buy; topic is optional |
| `POST /credits` | $1 for 10 credits (x402) | Credits activate only in `onAfterSettle`, then `CREDIT_SOLD` |
| `POST /haiku/credit` `{accountId, topic, ts, signature}` | 1 credit | Signed with the customer's Hedera key (checked against the mirror, 120 s window, single use). `CREDIT_USED` |
| `GET /credits/:accountId`, `GET /books`, `GET /health` | free | |
| `POST /admin/*` | loopback + `ADMIN_TOKEN` | `payable`, `pay-payable`, `equity`, `cost`, `spend-down`, `heartbeat`, `petition` |

All ledger amounts use `OPEN.asset` (`0.0.0`, tinybars). HBAR prices are fixed at OPEN from the mirror exchange rate ($0.10 per credit), so the credit unit never moves. Ledger entries go through a SQLite outbox and are published in strict `seq` order, so a failed HCS submit is retried and never leaves a gap.

A heartbeat runs every `HEARTBEAT_EVERY_SEC` (default 600). It posts `HEARTBEAT` on the ledger and `{agent, seq, runwayHours}` on Fiduciary's HEARTBEATS topic. If cash is below prepaid credits plus payables, or runway is under 12 h, it posts `PETITION` once. Runway is free cash divided by the trailing 24 h burn (`COST` + `PAYABLE`).

## Message shapes

Ledger topic (memo `fiduciary.ledger/1`, submit key = Haiku Desk, so every message is paid by the agent). One JSON object per message, single chunk, under 1024 bytes. Keys come in this order: `v`, `seq`, `ts`, `type`, then the fields below. The zod schema is `src/ledger-schema.ts`.

- `v`: always `1`.
- `seq`: agent-local, starts at 1, +1 per message, no gaps.
- `ts`: ISO time the agent wrote it. Consensus time is authoritative.
- `*Atomic`: integer strings in `OPEN.asset`. Here that is `0.0.0`, so tinybars.
- `txId`: SDK form `0.0.x@seconds.nnnnnnnnn`. For x402 sales the prefix is the facilitator fee payer, such as `0.0.7162784` for Blocky402.

| type | fields |
|-|-|
| `OPEN` | `agent, owner, asset: "0.0.0", creditUnitAtomic` |
| `CREDIT_SOLD` | `customer, credits, paidAtomic, txId, purchaseId, customerCredits, totalCredits, asset?` |
| `CREDIT_USED` | `customer, credits: 1, purchaseId, jobId, recognizedAtomic, customerCredits, totalCredits` |
| `REVENUE` | `customer, amountAtomic, txId, jobId, asset?` |
| `PAYABLE` | `supplier, invoiceId, amountAtomic, dueTs, memo` |
| `PAYABLE_PAID` | `supplier, invoiceId, amountAtomic, txId` |
| `COST` | `vendor, amountAtomic, txId?, memo` |
| `EQUITY_IN` | `from, amountAtomic, txId` |
| `HEARTBEAT` | `usdcAtomic, hbarTinybars, prepaidLiabilityAtomic, payablesAtomic, burnPerDayAtomic, runwayHours` (number, capped at 1000000 when nothing burns) |
| `PETITION` | `chapter: "7" \| "11" \| "auto", reason, runwayHours` |

`asset` appears only when a payment's asset differs from `OPEN.asset`, for example `"0.0.429274"` for a USDC buyer. `paidAtomic` is then in USDC micro-units. `usdcAtomic` in `HEARTBEAT` is the real USDC balance.

Examples from the live topic:

```json
{"v":1,"seq":1,"ts":"2026-12-03T17:45:44.051Z","type":"OPEN","agent":"0.0.10349677","owner":"0.0.10349727","asset":"0.0.0","creditUnitAtomic":"191570882"}
{"v":1,"seq":4,"ts":"2026-12-03T17:49:16.435Z","type":"CREDIT_SOLD","customer":"0.0.11716752","credits":10,"paidAtomic":"1915708820","txId":"0.0.7162784@1796320147.990407212","purchaseId":"6fc8e7a7ac95b39d","customerCredits":10,"totalCredits":10}
```

Fiduciary HEARTBEATS topic (open): `{"agent":"0.0.10349677","seq":N,"runwayHours":R}`. The payer must be the agent.
Missed heartbeats do not seize a solvent agent. After 3 silent intervals Fiduciary sets the enrollment to `NOTICE` (`noticeAt`, `graceEndsAt` on `GET /chapter/enrollments/:account`, plus a `NOTICE` message with `caseId: null` on DOCKETS). Any heartbeat within `NOTICE_GRACE_SEC` (default 86400) returns it to `ACTIVE`. After the grace, a case opens only if the agent is insolvent or the owner posts `{"t":"CONSENT","agent":"0.0.10349677","decision":"PETITION","approve":true}` with no `petition` field. Insolvency and allowance revocation still open a case at once. Time Fiduciary itself was asleep or down is not counted as silence.

Fiduciary CONSENT topic (open), paid by HAIKU_OWNER: `{"t":"CONSENT","agent":"0.0.10349677","decision":"PETITION","approve":true,"petition":<HCS sequence number of the PETITION>}` for a voluntary petition (posted at or after the PETITION), `{"caseId":"...","decision":"CLOSE","approve":true}` for a large close.

## Env (`.env`, mode 600, gitignored)

Required: `HAIKU_DESK_ACCOUNT_ID/PRIVATE_KEY`, `HAIKU_OWNER_ACCOUNT_ID/PRIVATE_KEY`, `GROQ_API_KEY`, `ADMIN_TOKEN` (32+ chars).
Optional: `GROQ_MODEL`, `PORT` (3800), `HOST` (127.0.0.1), `PUBLIC_URL`, `DB_PATH` (`out/haiku-desk.sqlite`), `LOG_LEVEL`, `MIRROR_URL`, `HEDERA_RPC_URL`, `FIDUCIARY_URL` (http://localhost:3700), `HEARTBEAT_EVERY_SEC`, `SPEND_DOWN_KEEP_HBAR` (15), `PETITION_RUNWAY_HOURS` (12), `TRUSTEE_ACCOUNT_ID`, `TRUSTEE_EVM`, `HEARTBEATS_TOPIC_ID`, `CONSENT_TOPIC_ID`, `PORTAL_PAT` (faucet API), `FUND_MODE`.
Written by the code: `HAIKU_LEDGER_TOPIC_ID` (first boot), and `CUSTOMER_1`, `CUSTOMER_2`, `QUILL`, `FAKE_CLAIMANT` `_ACCOUNT_ID/_PRIVATE_KEY` (setup step 2). Keys are never printed.

## Run

```sh
bun install
bun start                      # creates the ledger topic and posts OPEN on first boot
bun scripts/setup-demo.ts      # all steps; or e.g. "bun scripts/setup-demo.ts 4,5"
bun test && bun run typecheck
```

`bun test` on 2026-12-06:

```
 35 pass
 0 fail
Ran 35 tests across 5 files.
```

## More desks

A Chapter case consumes a desk, so each live case needs a fresh one. `scripts/create-desk.ts` makes a new instance in its own `DESK_HOME`: a fresh desk account funded by HAIKU_OWNER, its own `.env` (mode 600, keys never printed) and a `demo-state.json` that reuses the faucet-funded customers, Quill and FAKE_CLAIMANT, so those stay at arm's length. Every desk command then takes the same prefix.

```sh
bun scripts/create-desk.ts instances/desk5 3840
DESK_HOME=$PWD/instances/desk5 bun --env-file=instances/desk5/.env src/index.ts &   # keep running
DESK_HOME=$PWD/instances/desk5 bun --env-file=instances/desk5/.env scripts/setup-demo.ts 1,3,5
DESK_HOME=$PWD/instances/desk5 bun --env-file=instances/desk5/.env scripts/consent.ts enroll
DESK_HOME=$PWD/instances/desk5 bun --env-file=instances/desk5/.env scripts/enroll-via-plugin.ts autonomous
```

Setup step 4 is skipped on purpose for new desks: the shared neutral customers are nearly empty, and topping them up from the owner would make them related parties. `scripts/buy-haikus.ts <ROLE> <count> [everySec]` buys pay-per-call haikus over real x402 from any role, with a randomized pause between purchases.

Instances so far live in `instances/desk2`, `desk3` and `desk4`. desk4 (`0.0.11751041`, ERC-8004 agent 401) enrolled through the Agent Kit plugin and went through a full case on 2026-12-05: case `cmxau88ec000418gqljvlsfnb`, trigger `INSOLVENT`, Quill's open invoice preloaded and accepted, FAKE_CLAIMANT's 15 HBAR claim classed SUBORDINATED and rejected, Chapter 7, closed by HIP-551 batch `0.0.10349667-1796501564-088532677` (checked on the mirror: outer `ATOMICBATCH` and four inner transfers, all SUCCESS).

Setup steps (idempotent; public ids go to `out/demo-state.json`):
1. HAIKU_OWNER registers the ERC-8004 identity (base64 data URI) and approves the TRUSTEE EVM address for it.
2. Creates the demo accounts. CUSTOMER_1, CUSTOMER_2 and QUILL are funded from the Hedera faucet so the audit sees them at arm's length: paste the printed EVM addresses into portal.hedera.com/faucet (or set `PORTAL_PAT`). The script then completes each hollow account. FAKE_CLAIMANT is funded by HAIKU_OWNER on purpose. `FUND_MODE=owner` is a fallback that makes customers related parties.
3. Haiku Desk approves a 200 HBAR allowance to TRUSTEE. The owner sends 50 HBAR of equity (`EQUITY_IN`, checked on the mirror).
4. Each customer buys a credit pack over real x402 (HBAR) and one pay-per-call haiku, then spends 2 and 3 credits.
5. Quill invoices twice (`PAYABLE`). Invoice 1 is paid (`PAYABLE_PAID`); invoice 2 stays open.
6. HAIKU_OWNER posts `{"t":"CONSENT","decision":"ENROLL","agent":<desk>,"agentId":<id>,"approve":true}` to the CONSENT topic (Fiduciary only enrolls an agentId whose owner bound it to the paying account; setting the ERC-8004 `agentWallet` to the desk works too). Once the mirror shows it, Haiku Desk pays `POST {FIDUCIARY_URL}/chapter/enroll` over x402, then books the fee as `COST`. Skipped with a message if the backend is down.

## Demo beats

```sh
T="Authorization: Bearer $ADMIN_TOKEN"
curl -XPOST localhost:3800/admin/spend-down -H "$T" -H 'content-type: application/json' -d '{}'   # dividend to owner, heartbeat, PETITION
bun scripts/heartbeat-once.ts
bun scripts/consent.ts petition [petitionSeq]   # owner consents to the latest (or given) PETITION
bun scripts/consent.ts close <caseId>           # owner approves a large close, bound to the CONSENT_REQUEST waterfallHash
bun scripts/consent.ts enroll [agentId]         # owner binds the identity to Haiku Desk (step 6 does this itself)
```

## Full case in one command

`backend/scripts/e2e-case.ts` drives a whole Chapter case for one desk instance, from fresh buyers to the close batch, and checkpoints every stage in `backend/scripts/out/e2e-<desk>.json`. Rerunning the same command resumes at the first stage that is not done; each stage also checks the live state first, so a rerun never pays twice for the same step.

```sh
cd backend
bun --no-env-file scripts/e2e-case.ts desk3 --dry-run        # plan + what every stage sees now; sends nothing
bun --no-env-file scripts/e2e-case.ts desk3                  # run (or resume)
bun --no-env-file scripts/e2e-case.ts desk3 --from bids      # restart at a stage
bun --no-env-file scripts/e2e-case.ts desk3 --only teardown  # one stage
bun --no-env-file scripts/e2e-case.ts desk3 --chain hedera --dry-run  # auction on Hedera with testnet USDC 0.0.429274
E2E_CO_SIGN=1 bun --no-env-file scripts/e2e-case.ts desk5 --from spendDown --port 3840  # the live demo path for a fresh desk (see More desks)
```

`--port` names the desk's port when it is not the default for that instance. Starting at `spendDown` skips buyer funding, demand and the audit for a desk that already has its customers; the case opens about 30 s later and closes about 12 minutes after that with the default 10 minute claims window.

`--chain sepolia|hedera` (default sepolia, or `E2E_CHAIN`) names where the CCA must run. The backend picks the chain from its own `CCA_CHAIN`; the runner only verifies. Before the case has an auction it reads `backend/.env` (for Hedera: `CCA_CHAIN=hedera`, `CCA_HEDERA_CURRENCY=0x0000000000000000000000000000000000068cda`, `CCA_HEDERA_CURRENCY_KIND=usd-stable`, `CCA_HEDERA_VALIDATION_HOOK`, `CCA_MIN_BID_MICRO`); once it has one, it reads `chainId` and currency from `GET /chapter/cases/<id>/auction`. Any mismatch, or a checkpoint started on the other chain, stops the run. On Hedera the default bidders are HAIKU_OWNER and AUDITOR.

The orchestrator holds no keys. Every step that signs runs an existing script as a child with only `PATH`/`HOME` plus its own env files: desk scripts get `DESK_HOME` and `--env-file=instances/<desk>/.env`, `file-claim.ts` gets the backend then the desk `.env`, `bid-auction.ts` (Sepolia) and `e2e/bid-hedera.ts` (Hedera) the backend `.env`.

| Stage | What it does |
|---|---|
| fundBuyers | Waits until `BUYER_n` exist on the mirror. Never calls the faucet: fund the printed EVM addresses at portal.hedera.com/faucet. |
| fundUsdc | Checks only: each bidder holds `E2E_FUND_USDC` USDC and gas on the chosen chain (Hedera: account exists and is associated with USDC 0.0.429274). Prints the Circle faucet steps and waits; never calls a faucet or signs. On Hedera, associate first: the faucet says "Tokens sent" but nothing arrives at an unassociated account. |
| completeBuyers | `setup-demo.ts 2` with `EXTRA_BUYERS` (hollow account completion, funding origin). |
| demand | Paced `buy-haikus.ts` per buyer until each has `E2E_SALES_PER_BUYER` sales, counted on the mirror. |
| payable | Books a Quill `PAYABLE` unless the desk already owes `E2E_PAYABLE_HBAR`. |
| tunnel | Proxy that 404s `/admin` (any encoding) plus a cloudflared quick tunnel; waits for a public 402 on `/haiku`. |
| audit | HAIKU_OWNER pays a $1 audit with the public endpoint. Stops if arm's-length revenue minus costs is under $1, printing the findings. |
| spendDown | `/admin/spend-down`: dividend to the owner, heartbeat, `PETITION`. |
| waitCase | Waits for the case (`E2E_CO_SIGN=1` also posts the owner's petition consent). |
| fakeClaim | FAKE_CLAIMANT files a related-party claim during `CLAIMS`. |
| waitDecision | Prints chapter, floor, rationale and every ruling. |
| bids | Chapter 11 only: two bids from two roles, sized from the on-chain floor, at least the MinBidHook minimum. Refuses an auction on the other chain. Hedera bids approve the exact amount (HTS USDC rejects an unlimited allowance). |
| waitAuctionSettled | Prints winner, clearing price, proceeds, and auction, shares and sweep links (HashScan on Hedera, Etherscan on Sepolia). |
| closeConsent | Runs `consent.ts close` if a `CONSENT_REQUEST` appears. |
| waitClosed | Prints payouts, the identity NFT transfer, docket messages and HashScan links (plus the auction's on Hedera). |
| teardown | Stops the tunnel and proxy it started (pid and command both checked). |

Knobs (env, all optional): `E2E_BUYERS` (BUYER_1,BUYER_2,BUYER_3), `E2E_SALES_PER_BUYER` (12), `E2E_EVERY_SEC` (40), `E2E_PAYABLE_HBAR` (10), `E2E_KEEP_HBAR`, `E2E_FAKE_CLAIM_HBAR` (15), `E2E_CHAIN` (sepolia), `E2E_BIDDER_A`/`E2E_BIDDER_B` (HAIKU_DESK, HAIKU_OWNER; on Hedera HAIKU_OWNER, AUDITOR), `E2E_FUND_USDC` (5), `E2E_BID_A`/`E2E_BID_B` as `share,priceMultiple` (0.8,1.5 and 0.6,1.25), `E2E_MIN_BID_USDC` (1), `E2E_PROXY_PORT` (desk port + 1), `E2E_CO_SIGN`, `E2E_TIMEOUTS` like `fundBuyers=300,waitAuctionSettled=180` (minutes). The tunnel log is `backend/scripts/out/e2e-<desk>-tunnel.log`.

## Enroll through the Agent Kit plugin

Spec 07 has the desk enroll through the Fiduciary plugin (`../agent-kit-plugin`, imported from source, not published). `scripts/enroll-via-plugin.ts` runs `fiduciary_enroll_living_will_tool` for the desk in `DESK_HOME`, with `agentId` and the allowance from `out/demo-state.json` and the ledger topic from `.env`.

```sh
DESK_HOME=instances/desk3 bun --env-file instances/desk3/.env scripts/enroll-via-plugin.ts            # RETURN_BYTES: signs and pays nothing
DESK_HOME=instances/desk3 bun --env-file instances/desk3/.env scripts/enroll-via-plugin.ts autonomous # approvals + $0.25 fee from HAIKU_DESK
```

`bytes` mode returns the unsigned approval transactions (descriptions only are saved to `out/enroll-via-plugin.json`). `autonomous` executes the missing allowance and identity approval, then pays over x402 and books the fee as `COST` if the desk is up. The identity owner must have approved the trustee and posted the ENROLL consent first (setup steps 1 and 6, or `bun scripts/consent.ts enroll`); otherwise the tool signs nothing and lists the owner's steps. An already enrolled desk is detected before anything is built:

```
0.0.11726966 is already enrolled in Fiduciary Chapter (enrollment cmx8u7wwi00010al1arm66yom, ACTIVE). Nothing was paid.
```

## Live case with a revoked allowance (manual)

Spec 10 asks for one full case where the owner revokes the turnover allowance. Fiduciary treats a missing allowance as the `REVOKED` trigger (it beats every other trigger), opens the case at once, pulls only what the remaining allowances cover, and closes over what reached the estate. Nothing beyond the estate is ever pulled at close. `backend/src/modules/settlement/revoked.test.ts` covers the same flow offline. Use a fresh, enrolled desk that is not in a case, and expect about 2 HBAR of fees.

1. Check the desk is `ACTIVE`: `curl -s localhost:3700/chapter/enrollments/$HAIKU_DESK_ACCOUNT_ID`.
2. Revoke the HBAR allowance from the desk (approving 0 removes it):
   ```sh
   DESK_HOME=instances/desk3 bun --env-file instances/desk3/.env -e '
   import { AccountAllowanceApproveTransaction, Client, Hbar, PrivateKey } from "@hiero-ledger/sdk";
   const id = process.env.HAIKU_DESK_ACCOUNT_ID!, trustee = process.env.TRUSTEE_ACCOUNT_ID ?? "0.0.10349667";
   const c = Client.forTestnet().setOperator(id, PrivateKey.fromStringECDSA(process.env.HAIKU_DESK_PRIVATE_KEY!));
   const r = await new AccountAllowanceApproveTransaction().approveHbarAllowance(id, trustee, Hbar.fromTinybars(0)).execute(c);
   console.log(r.transactionId.toString(), (await r.getReceipt(c)).status.toString()); c.close();'
   ```
3. Within one watcher tick the DOCKETS topic shows `OPEN` with trigger `REVOKED` and reason `HBAR allowance to trustee no longer on mirror`, then `TURNOVER` with `status: "NOTHING"` (or only the USDC still allowed).
4. File claims as usual (`backend/scripts/file-claim.ts`), let the window close (or force it), and let rulings and the decision run.
5. The `CLOSE` docket and `GET /chapter/cases/:id/waterfall` must show payouts that sum to the estate balance: with nothing pulled, every claim stays unpaid on the record and the only line is the trustee's 0.5 HBAR float coming back. The desk keeps its own HBAR.
