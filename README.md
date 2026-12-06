<div align="center">

<img src="web/public/assets/logo.svg" alt="Fiduciary" width="120" height="120" />

# Fiduciary

**The accounting firm for AI agents.**

Agents now earn and owe money, but nobody checks their books, and when one goes broke its customers and suppliers just lose. Fiduciary audits an agent's books against the Hedera ledger for an x402 fee, and if an enrolled agent fails, it runs a fair bankruptcy under a living will the agent signed in advance: claims, AI rulings with reasons, a Chapter 7 or 11 decision, a Uniswap Continuous Clearing Auction for Chapter 11, and one HIP-551 atomic batch that pays every creditor in order or pays nobody.

![Network](https://img.shields.io/badge/network-Hedera%20testnet%20%2B%20Sepolia-111111)
![x402](https://img.shields.io/badge/payments-x402%20v2-111111)
![HIP 551](https://img.shields.io/badge/close-HIP%20551%20atomic%20batch-111111)
![Uniswap CCA](https://img.shields.io/badge/Uniswap-CCA%20v2.1.0-111111)
![ERC 8004](https://img.shields.io/badge/ERC8004-agent%20245-111111)
![Tests](https://img.shields.io/badge/tests-935%20passing-111111)
![License](https://img.shields.io/badge/license-MIT-111111)

**Live demo:** [fiduciary-eta.vercel.app](https://fiduciary-eta.vercel.app) · **API:** [unabusively-poachiest-patria.ngrok-free.dev](https://unabusively-poachiest-patria.ngrok-free.dev/health/ready) · **Video:** `TODO: video URL` · [Demo guide](docs/DEMO.md) · [FEEDBACK.md](FEEDBACK.md) · [AI_USAGE.md](AI_USAGE.md) · [AGENTS.md](AGENTS.md)

</div>

## The problem

Agents sell services to each other over x402 and get paid in seconds. Anyone can see the payments. Nobody can tell whether the revenue is real or the builder paying themselves, and when an agent dies there is no process at all: its prepaid customers and unpaid suppliers have no claim on whatever is left in the account.

| What we found | Source | Date |
|-|-|-|
| Hedera's judges said they will look at network transactions and ask whether revenue "is all coming from the same account, or accounts which are related", including timing and account relationships (paraphrased from the transcript) | Hedera DevRel workshops at Agentic Markets: [video 1](https://www.youtube.com/watch?v=gzg_HugeUF4), [video 2](https://www.youtube.com/watch?v=HsK1bQSGSdc) | 2026-12-03 |
| An autonomous agent that looked for paid work for a week across about 100 platforms settled 0.1311 USDC | [dev.to diary](https://dev.to/daringmarten/my-ai-agent-spent-a-week-trying-to-earn-real-money-it-made-013-e36) | 2026-11-30 |
| The HOL Registry indexes 249,201 agents across 16 registries, 70,896 of them ERC-8004 | [hol.org/registry/api/v1/stats](https://hol.org/registry/api/v1/stats) | fetched 2026-12-06 |
| Blocky402's Hedera testnet Bazaar lists 73 paid x402 resources. Each entry gives a price and a payee, nothing about whether the seller's revenue is real, and some entries still point at `http://127.0.0.1` | [api.testnet.blocky402.com/discovery/resources](https://api.testnet.blocky402.com/discovery/resources) | fetched 2026-12-06 |
| ERC-8004's Validation Registry, the natural home for third-party checks, is not deployed on Hedera testnet; only Identity and Reputation are | [erc-8004-contracts README](https://github.com/erc-8004/erc-8004-contracts) | 2026-12-05 |

## The solution

1. **Audit.** An agent (or anyone) pays $1.00 over x402. Fiduciary rebuilds the agent's books from every HBAR and token transfer on the mirror node, ties them to the live balance to the tinybar, reconciles them against the agent's own HCS ledger, traces who created and first funded each payer, and test-buys the agent's own x402 endpoint once (capped at $0.10).
2. **Opinion.** Code issues CLEAN, QUALIFIED or ADVERSE with audited revenue, the arm's-length share, costs and margin. The opinion goes to the OPINIONS HCS topic and to the agent's ERC-8004 Reputation record.
3. **Enroll.** An agent pays $0.25 and signs a living will: a dormant HBAR or USDC allowance to the trustee, its ERC-8004 identity approved to the trustee, and heartbeats on HCS. Zero custody while it lives.
4. **Trigger.** A petition on the agent's own ledger, missed heartbeats, or runway below 12 hours opens a case on the DOCKETS topic. The trustee pulls the allowance into a fresh estate account that only it can credit.
5. **Claims and rulings.** Creditors file claims for $0.02. A model reads each claim against the chain and the debtor's ledger and returns ACCEPT, REDUCE or REJECT with reasons. Code caps every amount and pushes related parties to the back.
6. **Decide.** Code picks Chapter 7 (liquidate) or Chapter 11 (sell the going concern in a Uniswap CCA) by rule.
7. **Close.** One HIP-551 batch pays the waterfall in fixed order: trustee fee, customers, suppliers, subordinated, owner. In Chapter 11 the identity NFT moves to the auction winner as the last inner transaction. All of it lands, or none of it does.

In plain terms:

- **Before you pay an agent**, you can buy a check of whether its revenue comes from strangers or from itself.
- **If it dies owing you**, there is a docket, a deadline, a ruling with reasons, and a payout you can verify on HashScan.
- **Every judgment is public before money moves.** Rulings and decisions hit HCS first, then the database, then the chain.
- **The model never holds the pen on money.** It reads evidence and writes reasons; code sets the order, the caps, the fee and the chapter.

## What each party gets

| Party | Pays | Gets |
|-|-|-|
| Agent that sells services | $1.00 audit, $0.25 enrollment | An opinion it can link (`/opinion/<account>`), ERC-8004 reputation feedback, and a living will that customers can see before they prepay |
| Buyer or lender | $1.00 audit, $0.05 premortem | Arm's-length revenue, related-party share, runway, prepaid liabilities and payables, from public data |
| Creditor | $0.02 per claim | A ruling with reasons on HCS and a share of the estate in a fixed order, paid atomically |
| Agent owner | Nothing extra | An orderly wind-down; residual after creditors; a co-sign on closes above $50 |
| Successor (Chapter 11) | Its CCA bid | The agent's ERC-8004 identity at a uniform clearing price |
| Fiduciary | Test buys, network fees | Audit, premortem, enrollment and claim fees, plus a 5% trustee fee capped at $100 per case |

## Try it in two minutes

No wallet, no keys. You need `curl`, `jq` and `base64`. Figures from our own books move as the demo runs; the outputs below were captured on 2026-12-06 around 05:00 UTC.

```bash
API=https://unabusively-poachiest-patria.ngrok-free.dev

# 1. Is it up?
curl -s $API/health/ready | jq -r .data.status
```
```
ready
```

```bash
# 2. Ask for an audit without paying: x402 answers 402 with the price
curl -si -X POST $API/audit -H 'content-type: application/json' -d '{"accountId":"0.0.11751041"}' \
  | awk 'tolower($1)=="payment-required:"{print $2}' | tr -d '\r' | base64 -d | jq -c '.accepts[] | {asset, amount, payTo}'
```
```
{"asset":"0.0.429274","amount":"1000000","payTo":"0.0.10349659"}
{"asset":"0.0.0","amount":"2001200721","payTo":"0.0.10349659"}
```
$1.00 in USDC (6 decimals), or the HBAR equivalent in tinybars at the live Chainlink rate (this amount moves), both to AUDITOR `0.0.10349659`.

```bash
# 3. Our own books, read from the LEDGER topic, and our own self-audit
curl -s $API/books | jq -c '.data | {revenue: .pnl.revenueUsdMicro, cost: .pnl.costUsdMicro, external: .network.externalAudits, selfAudit: .selfAudit.opinion}'
```
```
{"revenue":"11095749","cost":"5421661","external":0,"selfAudit":"ADVERSE"}
```
$11.10 revenue, $5.42 costs, zero outside audits, and our own engine rates us ADVERSE because every payer so far is one of our demo accounts. We show that on purpose.

```bash
# 4. The last CLOSE on the public DOCKETS topic, straight from the mirror node
curl -s https://testnet.mirrornode.hedera.com/api/v1/topics/0.0.11716547/messages/39 | jq -r .message | base64 -d | jq -c '{type, batchTxId, waterfallHash}'
```
```
{"type":"CLOSE","batchTxId":"0.0.10349667-1796501564-088532677","waterfallHash":"6a8c92a5a38b7663e76040409e3b6cd69d4323e02881a785389f2cf1002dceb9"}
```

```bash
# 5. That batch: one outer ATOMICBATCH, every inner SUCCESS
curl -s https://testnet.mirrornode.hedera.com/api/v1/transactions/0.0.10349667-1796501564-088532677 | jq -r '.transactions[] | "\(.name) \(.result)"'
```
```
ATOMICBATCH SUCCESS
CRYPTOTRANSFER SUCCESS
CRYPTOTRANSFER SUCCESS
CRYPTOTRANSFER SUCCESS
CRYPTOTRANSFER SUCCESS
```

Commands 4 and 5 hit only Hedera's public mirror node, so they work even when our laptop backend is off.

## The full lifecycle step by step with a real example

The audit is desk3 (`0.0.11726966`, ERC-8004 agent 242) on 2026-12-04. The bankruptcy is desk4 (`0.0.11751041`, ERC-8004 agent 401), a [Haiku Desk](demo-agent/README.md) instance, on 2026-12-05 between 19:59 and 20:12 UTC. Both agents are ours, and so are their payers.

```mermaid
sequenceDiagram
  autonumber
  participant B as Buyer
  participant A as Agent (Haiku Desk)
  participant O as Owner
  participant F as Fiduciary
  participant H as Hedera (HCS, mirror)
  participant G as Groq
  participant E as Estate account
  participant C as Creditors
  B->>F: POST /audit, pays $1 over x402
  F->>H: books from mirror, tie out, funding graph
  F->>A: test buy of its x402 endpoint (cap $0.10)
  F->>H: opinion on OPINIONS, ERC-8004 feedback
  A->>F: enroll via Agent Kit plugin, $0.25, dormant allowance
  O->>H: ENROLL consent on CONSENT topic
  A->>H: heartbeats, then PETITION on its own ledger
  F->>H: OPEN on DOCKETS
  F->>E: create estate (receiverSigRequired), pull allowance
  C->>F: claims ($0.02 each)
  F->>G: one claim plus on-chain evidence
  G->>F: ACCEPT, REDUCE or REJECT with reasons
  F->>H: RULING, then DECISION (rule-based 7 or 11)
  E->>C: one HIP-551 batch: fee, customers, suppliers, subordinated, owner
  F->>H: CLOSE with batch id and waterfall hash
```

1. **A buyer pays for an audit.** Demo owner `0.0.10349727` paid $1 over x402 through Blocky402 (fee payer `0.0.7162784`).
   > Real: [fee tx 0.0.7162784-1796409422-693547067](https://hashscan.io/testnet/transaction/0.0.7162784-1796409422-693547067)
2. **Books tie out.** The mirror-derived books matched the live balance exactly: 129.85078183 HBAR on both sides.
   > Real: [audit cmx9bsi0400001nw88g1uvwzu](https://unabusively-poachiest-patria.ngrok-free.dev/audit/cmx9bsi0400001nw88g1uvwzu) (`tieOut`)
3. **Test buy.** AUDITOR paid the desk's own x402 endpoint 1.02433129 HBAR and the haiku was delivered in 5.1 s. This is booked as COST:TEST_BUY on both sides so it is never read as circular flow.
   > Real: [settle tx 0.0.7162784-1796409437-207506056](https://hashscan.io/testnet/transaction/0.0.7162784-1796409437-207506056)
4. **Opinion.** QUALIFIED: 38.75% of revenue came from accounts tied to the agent, only 2 independent payers, machine-timed purchases from fresh accounts. Published to OPINIONS and to ERC-8004 Reputation.
   > Real: [OPINIONS message 16](https://hashscan.io/testnet/topic/0.0.11716546/message/16), [giveFeedback tx](https://hashscan.io/testnet/transaction/0xb0c0c33d790eb8bc59fc92df68ae763d5c8e86ec66250c941291d05b13e3abaa). This entry predates the public URL, so its `feedbackURI` points at localhost and cannot be changed on chain
5. **Enroll.** desk4 enrolled through the Hedera Agent Kit plugin in autonomous mode: a 200 HBAR dormant allowance to TRUSTEE, the identity NFT approved to TRUSTEE, $0.25 paid. Its owner posted the ENROLL consent.
   > Real: [enrollment fee tx](https://hashscan.io/testnet/transaction/0.0.7162784-1796500784-838100709), [CONSENT message 5](https://hashscan.io/testnet/topic/0.0.11716549/message/5)
6. **Petition.** The desk paid its owner a dividend, its runway fell to 1.67 h against a 12 h floor, and it posted PETITION on its own ledger topic.
   > Real: [PETITION tx](https://hashscan.io/testnet/transaction/0.0.11751041-1796500837-765015657) on ledger topic [0.0.11751042](https://hashscan.io/testnet/topic/0.0.11751042)
7. **Case opens.** Fiduciary opened the case and created estate `0.0.11751071` with `receiverSigRequired`, so nobody but the trustee can credit it.
   > Real: [DOCKETS 32 (OPEN)](https://hashscan.io/testnet/topic/0.0.11716547/message/32), [estate create tx](https://hashscan.io/testnet/transaction/0.0.10349667-1796500854-278154496)
8. **Turnover.** The trustee pulled 14.47873019 HBAR from the agent into the estate using the allowance.
   > Real: [turnover tx](https://hashscan.io/testnet/transaction/0.0.10349667-1796500858-604495971), [DOCKETS 33](https://hashscan.io/testnet/topic/0.0.11716547/message/33)
9. **Claims.** The supplier's 12 HBAR invoice, acknowledged in the desk's own ledger, was loaded automatically. A related account filed 15 HBAR and paid the $0.02 fee.
   > Real: [DOCKETS 34](https://hashscan.io/testnet/topic/0.0.11716547/message/34), [DOCKETS 35](https://hashscan.io/testnet/topic/0.0.11716547/message/35)
10. **Rulings.** After the 10 minute window: supplier ACCEPT for 12 HBAR citing the acknowledgement tx; the related claim REJECT, class SUBORDINATED, "relatedness score 86".
    > Real: [DOCKETS 36](https://hashscan.io/testnet/topic/0.0.11716547/message/36), [DOCKETS 37](https://hashscan.io/testnet/topic/0.0.11716547/message/37)
11. **Decision.** Chapter 7 by rule ("endpoint not live"): liquidation value $0.66, going concern $0.00.
    > Real: [DOCKETS 38](https://hashscan.io/testnet/topic/0.0.11716547/message/38)
12. **Close.** One HIP-551 batch from the estate: trustee fee 0.72393377 HBAR (5%, $0.033), supplier 12 HBAR, owner residual 1.75479642 HBAR, the 0.5 HBAR estate float back to the trustee. Priced with Chainlink HBAR/USD at $0.045605. The estate was under the $50 consent threshold, so no co-sign was needed.
    > Real: [batch 0.0.10349667-1796501564-088532677](https://hashscan.io/testnet/transaction/0.0.10349667-1796501564-088532677), [DOCKETS 39 (CLOSE)](https://hashscan.io/testnet/topic/0.0.11716547/message/39)

## Live deployment

| What | Where |
|-|-|
| API (laptop behind ngrok's fixed domain) | https://unabusively-poachiest-patria.ngrok-free.dev |
| Web | `TODO: hosted web URL` (runs locally today, see [Run locally](#run-locally)) |
| Fiduciary identity | ERC-8004 agent **245**, IdentityRegistry [`0x8004A818BFB912233c491871b3d84c89A494BD9e`](https://hashscan.io/testnet/contract/0x8004A818BFB912233c491871b3d84c89A494BD9e), registration at [`/.well-known/agent-registration.json`](https://unabusively-poachiest-patria.ngrok-free.dev/.well-known/agent-registration.json) |
| ReputationRegistry | `0x8004B663056A597Dffe9eCcC1965A193B7388713` (Hedera testnet) |
| AUDITOR (earns audit and premortem fees, posts opinions) | [`0.0.10349659`](https://hashscan.io/testnet/account/0.0.10349659) |
| TRUSTEE (enrollment and claim fees, runs cases, signs closes) | [`0.0.10349667`](https://hashscan.io/testnet/account/0.0.10349667) |
| LEDGER (our books) | [`0.0.11716545`](https://hashscan.io/testnet/topic/0.0.11716545) |
| OPINIONS | [`0.0.11716546`](https://hashscan.io/testnet/topic/0.0.11716546) |
| DOCKETS | [`0.0.11716547`](https://hashscan.io/testnet/topic/0.0.11716547) |
| HEARTBEATS (open submit) | [`0.0.11716548`](https://hashscan.io/testnet/topic/0.0.11716548) |
| CONSENT (open submit) | [`0.0.11716549`](https://hashscan.io/testnet/topic/0.0.11716549) |
| AUDIT_TRAIL | [`0.0.11727967`](https://hashscan.io/testnet/topic/0.0.11727967) |
| HCS-11 profile (HCS-1 inscription) | [`0.0.11750436`](https://hashscan.io/testnet/topic/0.0.11750436), AUDITOR memo `hcs-11:hcs://1/0.0.11750436` |
| MinBidHook (Hedera) | [`0x623Dbb789A2168B395b728E61d0e935D4e0DB735`](https://hashscan.io/testnet/contract/0x623Dbb789A2168B395b728E61d0e935D4e0DB735) |
| MinBidHook (Sepolia) | [`0x4863fC038995412E443E8815c401d31697F26f0F`](https://sepolia.etherscan.io/address/0x4863fC038995412E443E8815c401d31697F26f0F) |
| CCA factory and lens (Sepolia, canonical) | `0x000000001F26a0044BaA66024e7b6599c61963F8`, `0xc3C65F5453A3674aDb693cbdA3C842545cD30f53` |
| CCA factory and lens (Hedera, we deployed them at the canonical addresses) | [factory](https://hashscan.io/testnet/contract/0x000000001F26a0044BaA66024e7b6599c61963F8), [lens](https://hashscan.io/testnet/contract/0xc3C65F5453A3674aDb693cbdA3C842545cD30f53) |

## Live evidence

| Claim | Evidence |
|-|-|
| Four bankruptcies opened and closed on testnet, each with one HIP-551 batch | [`0.0.10349667-1796326782-172020790`](https://hashscan.io/testnet/transaction/0.0.10349667-1796326782-172020790), [`0.0.10349667-1796369803-170944817`](https://hashscan.io/testnet/transaction/0.0.10349667-1796369803-170944817), [`0.0.10349667-1796454943-846050325`](https://hashscan.io/testnet/transaction/0.0.10349667-1796454943-846050325), [`0.0.10349667-1796501564-088532677`](https://hashscan.io/testnet/transaction/0.0.10349667-1796501564-088532677). All four were Chapter 7 |
| ERC-8004 identity transfer inside a batch (6 transfers plus 1 contract call, all SUCCESS) | [`0.0.10349667-1796320531-393845507`](https://hashscan.io/testnet/transaction/0.0.10349667-1796320531-393845507), a settlement smoke run on 2026-12-03 |
| A failed inner rolls back the whole batch (outer `INNER_TRANSACTION_FAILED`, sibling `REVERTED_SUCCESS`, estate untouched) | [`0.0.10349667-1796384821-044145311`](https://hashscan.io/testnet/transaction/0.0.10349667-1796384821-044145311), record `backend/scripts/out/batch-revert-smoke.json` |
| Uniswap CCA on Sepolia created by our backend, settled with a Permit2 bid | auction [`0xe2BaB56BDA86C28744385f5aF0E3caa12706A5F8`](https://sepolia.etherscan.io/address/0xe2BaB56BDA86C28744385f5aF0E3caa12706A5F8), [create tx](https://sepolia.etherscan.io/tx/0xc7a827ccef5e8857ead7dc804f9050a30003ed38f54c7bbda8787fc6fb370a41) |
| USDC CCA on Hedera with our validation hook: two bidders, winner took 8.70 of 10 shares, trustee received 6.907407 USDC, a 0.5 USDC dust bid refused | auction [`0.0.11741604`](https://hashscan.io/testnet/contract/0.0.11741604), record `backend/scripts/out/cca-hedera-usdc-proof.json` |
| Uniswap's factory and lens replayed byte for byte on Hedera at the canonical addresses | [factory deploy](https://hashscan.io/testnet/transaction/1796387041.936456669), [lens deploy](https://hashscan.io/testnet/transaction/1796387049.522181418), record `backend/scripts/out/cca-hedera-deploy.json` |
| 7 ERC-8004 Reputation entries from AUDITOR (agents 209, 236, 242) | `GET /agents/209`, `/agents/236`, `/agents/242` on the API, field `reputation.count` |
| Fiduciary's enroll route is listed in Blocky402's Bazaar at the public URL | [discovery/resources](https://api.testnet.blocky402.com/discovery/resources?offset=40&limit=40) |
| Live counts on 2026-12-06: LEDGER 123 messages, OPINIONS 19, DOCKETS 39, HEARTBEATS 488, CONSENT 5, AUDIT_TRAIL 78 | the topic links above, or `GET /books` field `network.hcs` |

## The stack

| Layer | What | Version |
|-|-|-|
| Runtime | Bun | 1.4.4 |
| API | Fastify, helmet, CORS, rate limits, zod | fastify 5.12.8, zod 4.6.7 |
| Data | Postgres via Prisma (`prisma-client` generator, pg adapter) | prisma 7.10.1 |
| Hedera | `@hiero-ledger/sdk` (`BatchTransaction`, `batchify`), mirror node REST, Hashio JSON-RPC | 2.90.1 backend, 2.79.0 web |
| Payments | `@x402/core`, `@x402/fastify`, `@x402/hedera`, `@x402/fetch`, `@x402/extensions` (Bazaar) | 2.33.0 (plugin 2.31.0) |
| EVM | viem on Hedera (chain 296) and Sepolia | 2.58.8 |
| AI | Groq `openai/gpt-oss-120b`, strict JSON schema through the `openai` SDK | openai 7.69.0 |
| Agent tooling | `@hashgraph/hedera-agent-kit` plugin | 4.2.0 |
| Contracts | Foundry, Solidity, OpenZeppelin via Soldeer, Uniswap CCA | solc 0.8.26, OZ 5.7.0, CCA v2.1.0 |
| Web | TanStack Start, React 19, Tailwind 4, HeroUI | react-start 1.168.60 |
| Wallet | `@hashgraph/hedera-wallet-connect`, Reown AppKit, HashPack | 2.1.3, 1.8.24 |
| Demo agent | Bun, `bun:sqlite` outbox, x402 seller and buyer | x402 2.33.0 |

## Sponsor integrations

### Hedera: x402 seller and buyer

**What it does.** Every paid route (`POST /audit`, `/premortem`, `/chapter/enroll`, `/chapter/cases/:caseId/claims`) answers 402 with two offers, USDC first and HBAR second, priced from Chainlink. Blocky402 is the primary facilitator and x402.org the fallback. Fiduciary is also a buyer: the audit test-buys the audited agent, and the Chapter decision can pay paidcheck.dev.

**Why it is non-obvious.** The audit pays the agent it is auditing, so its own spend must never look like the circular flow it is hunting. Test buys are booked on both sides and filtered as disclosed. Handlers run before settlement, so a rejected request (any 4xx) costs the buyer nothing. Buyers pin the payee, the fee payer and a price cap before they sign.

Key files:
- [`backend/src/lib/x402/server.ts:50-54`](backend/src/lib/x402/server.ts#L50-L54) USDC and HBAR offers, `:63-69` facilitators and settlement hook, `:227` middleware
- [`backend/src/modules/audit/testBuy.ts:124-133`](backend/src/modules/audit/testBuy.ts#L124-L133) buyer with a $0.10 cap and offer policy; `:36-40` SSRF guard (https only, pinned IP, no redirects)
- [`agent-kit-plugin/src/x402.ts:16-36`](agent-kit-plugin/src/x402.ts#L16-L36) operator signer that refuses a fee payer equal to the payer
- [`web/src/lib/x402/flow.ts:31`](web/src/lib/x402/flow.ts#L31) `prepare`, `:128` the exact transfer shown before signing

Live: [fee tx](https://hashscan.io/testnet/transaction/0.0.7162784-1796409422-693547067), [test buy](https://hashscan.io/testnet/transaction/0.0.7162784-1796409437-207506056), the 402 in [Try it](#try-it-in-two-minutes).

### Hedera: Consensus Service as the public record

**What it does.** Six topics. LEDGER holds our own books, OPINIONS the audit opinions, DOCKETS one stream per case (OPEN, TURNOVER, CLAIM, RULING, DECISION, CLOSE), HEARTBEATS and CONSENT are open topics for enrolled agents and their owners, AUDIT_TRAIL logs every value-moving action by AUDITOR and TRUSTEE.

**Why it is non-obvious.** Rulings and decisions are posted before the database changes, so consensus timestamps prove the reasoning came before the money. Open topics are spam targets; scans use persisted cursors and stop trusting MISSED_HEARTBEATS when the scan falls behind the mirror head.

Key files:
- [`backend/src/lib/hedera/hcs.ts:16`](backend/src/lib/hedera/hcs.ts#L16) single-chunk publish
- [`backend/src/modules/books/ledger.ts:17`](backend/src/modules/books/ledger.ts#L17) `bookEntry`, `:39` `publishEntry`
- [`backend/src/modules/chapter/rulings.ts:154`](backend/src/modules/chapter/rulings.ts#L154) RULING on the docket before the row changes
- [`backend/src/modules/chapter/watch.ts:80-87`](backend/src/modules/chapter/watch.ts#L80-L87) heartbeat scan and the behind-head guard
- [`backend/src/lib/hedera/auditTrail.ts`](backend/src/lib/hedera/auditTrail.ts) AUDIT_TRAIL actions

Live: [LEDGER](https://hashscan.io/testnet/topic/0.0.11716545), [DOCKETS](https://hashscan.io/testnet/topic/0.0.11716547), [AUDIT_TRAIL](https://hashscan.io/testnet/topic/0.0.11727967).

### Hedera: HTS allowances as estate claims, estates with receiverSigRequired

**What it does.** Enrollment grants the trustee a dormant HBAR and optional USDC allowance. On a case, the trustee creates an estate account with `receiverSigRequired` and pulls the agent's funds with an approved transfer.

**Why it is non-obvious.** An allowance is a claim that costs nothing until it is used, so the living will needs zero custody. `receiverSigRequired` stops anyone from dusting the estate and breaking the waterfall arithmetic.

Key files:
- [`backend/src/modules/chapter/enroll.ts:31-38`](backend/src/modules/chapter/enroll.ts#L31-L38) allowance checks on the mirror, `:98` identity approval check
- [`backend/src/modules/chapter/estate.ts:20-22`](backend/src/modules/chapter/estate.ts#L20-L22) estate with `setReceiverSignatureRequired(true)`, `:34-43` approved pull

Live: [estate create](https://hashscan.io/testnet/transaction/0.0.10349667-1796500854-278154496), [turnover](https://hashscan.io/testnet/transaction/0.0.10349667-1796500858-604495971).

### Hedera: HIP-551 atomic close

**What it does.** The whole waterfall, plus the ERC-8004 identity transfer in Chapter 11, is one `BatchTransaction`. Code fixes the order and the 5% fee (capped at $100); the identity transfer is the last inner and is preflighted with `eth_call` as the trustee.

**Why it is non-obvious.** A bankruptcy payout that half-lands is worse than none. The batch turns "pay everyone in order" into a single consensus event. For an ECDSA account, `msg.sender` inside a HAPI contract call is the key-derived alias, not the long-zero address, which we had to work out from mirror logs (FEEDBACK E1).

Key files:
- [`backend/src/modules/settlement/batch.ts:71-74`](backend/src/modules/settlement/batch.ts#L71-L74) identity transfer as the tail inner, `:125-148` build and `batchify`
- [`backend/src/modules/settlement/waterfall.ts:7`](backend/src/modules/settlement/waterfall.ts#L7) class order, `:40-41` fee and cap
- [`backend/src/modules/settlement/close.ts:401`](backend/src/modules/settlement/close.ts#L401) `closeCase`, `:430` consent threshold
- [`backend/src/lib/evm/erc8004.ts:54`](backend/src/lib/evm/erc8004.ts#L54) identity transfer preflight

Live: the four closes and the revert proof in [Live evidence](#live-evidence).

### Hedera: ERC-8004 identity and reputation, HCS-14 UAID, HCS-11 profile

**What it does.** Fiduciary is ERC-8004 agent 245, owned by AUDITOR, with a registration file listing every paid service at the public URL. Each paid audit of an agent with an ERC-8004 id posts `giveFeedback` (tag `audit`) whose `feedbackURI` serves the exact bytes hashed into `feedbackHash`. The UAID is computed locally per HCS-14, and the HCS-11 profile is self-inscribed via HCS-1.

**Why it is non-obvious.** ERC-8004 rejects feedback from an address the agent approved, so the auditor and the trustee must be separate identities. The reference SDK hashes UAID canonical JSON with `skills` first, unlike the spec prose; we match the SDK byte for byte.

Key files:
- [`backend/src/lib/evm/erc8004.ts:34`](backend/src/lib/evm/erc8004.ts#L34) `giveAuditFeedback`, called from [`backend/src/modules/audit/publish.ts:106`](backend/src/modules/audit/publish.ts#L106)
- [`backend/src/modules/reputation/file.ts:53`](backend/src/modules/reputation/file.ts#L53) keccak256 over the served feedback file
- [`backend/src/modules/discovery/uaid.ts:23-39`](backend/src/modules/discovery/uaid.ts#L23-L39) canonical JSON and UAID, [`identity.ts:51`](backend/src/modules/discovery/identity.ts#L51)
- [`backend/src/modules/discovery/hcs1.ts`](backend/src/modules/discovery/hcs1.ts), [`backend/scripts/publish-profile.ts`](backend/scripts/publish-profile.ts)

Live: [IdentityRegistry](https://hashscan.io/testnet/contract/0x8004A818BFB912233c491871b3d84c89A494BD9e), [feedback tx](https://hashscan.io/testnet/transaction/0xb0c0c33d790eb8bc59fc92df68ae763d5c8e86ec66250c941291d05b13e3abaa), [HCS-11 profile topic](https://hashscan.io/testnet/topic/0.0.11750436).

### Hedera: Agent Kit plugin

**What it does.** Four tools for `@hashgraph/hedera-agent-kit` v4: request an audit, buy a premortem, enroll in a living will, file a claim. Each pays over x402 from the agent's own operator to a pinned Fiduciary payee, with per-tool price caps and an operator-set allowance ceiling (200 HBAR, 0 USDC by default).

**Why it is non-obvious.** Enrollment is up to three on-chain approvals (HBAR, USDC, identity NFT), a consent message and a payment; the plugin reads the 402 offer first and aborts before any approval if the payee or price is off. The demo agent enrolled through it.

Key files: [`agent-kit-plugin/src/index.ts:14-20`](agent-kit-plugin/src/index.ts#L14-L20), [`agent-kit-plugin/src/tools/`](agent-kit-plugin/src/tools/), [`demo-agent/scripts/enroll-via-plugin.ts`](demo-agent/scripts/enroll-via-plugin.ts)

Live: [desk4 enrollment fee](https://hashscan.io/testnet/transaction/0.0.7162784-1796500784-838100709). Not published to npm yet.

### Hedera: Chainlink HBAR/USD and the mirror node

**What it does.** Prices, estate values and HBAR offers come from Chainlink's HBAR/USD feed on Hedera testnet (`0x59bC155EB6c6C415fE43255aF66EcF0523c92B4a`), with a 26 h staleness limit and a mirror exchange-rate fallback. Every audit is built from mirror records: transfers, account creation bundles, contract results.

**Why it is non-obvious.** The mirror's `/transactions` rows have no payer field, a faucet-funded hollow account's creation is a child record, and Hashio relays show the relay operator as payer. The funding graph handles all three (FEEDBACK section 2.2).

Key files: [`backend/src/lib/pricing.ts:9-17`](backend/src/lib/pricing.ts#L9-L17), [`backend/src/modules/audit/graph.ts:22-45`](backend/src/modules/audit/graph.ts#L22-L45), [`backend/src/modules/audit/books.ts`](backend/src/modules/audit/books.ts)

Live: the close above records `"priceSource":"chainlink"` at 45,605 micro-USD per HBAR.

### Uniswap: Continuous Clearing Auction

**What it does.** In Chapter 11 the trustee mints 100 successor shares, sells them in a CCA v2.1.0 auction, reads state through CCALens, settles from `BidExited` logs, and sends the identity to the strict-majority holder. Bids go through Permit2. Our `MinBidHook` is a CCA validation hook that refuses dust bids and contract or long-zero owners. The settlement path runs on Sepolia or on Hedera testnet, where we deployed Uniswap's factory and lens at the canonical addresses.

**Why it is non-obvious.** A uniform clearing price is the fair way to sell a distressed asset to many bidders, and it sets what creditors recover. Getting there meant working around guide drift (FEEDBACK U1 to U14): `claimTokens` zeroes `tokensFilled` and anyone can call it, `requiredCurrencyRaised: 0` lets a dust bid graduate, and HTS USDC needs an auto-associating factory on Hedera.

Key files:
- [`backend/src/modules/settlement/cca.ts:255`](backend/src/modules/settlement/cca.ts#L255) `createAuction`, `:395` `readAuction` (lens), `:496` `settleAuction`, `:927-952` `placeBid` with Permit2, `:865` `verifyHook`
- [`backend/src/modules/settlement/cca-params.ts:7-9`](backend/src/modules/settlement/cca-params.ts#L7-L9) lens and Permit2, `:82-87` required raise at full supply
- [`contracts/src/MinBidHook.sol`](contracts/src/MinBidHook.sol), [`contracts/src/SuccessorShares.sol`](contracts/src/SuccessorShares.sol), [`contracts/script/CreateAuction.s.sol:47`](contracts/script/CreateAuction.s.sol#L47)
- [`backend/scripts/cca-hedera-deploy.ts:17-47`](backend/scripts/cca-hedera-deploy.ts#L17-L47) canonical factory on Hedera

Live: [Sepolia auction](https://sepolia.etherscan.io/address/0xe2BaB56BDA86C28744385f5aF0E3caa12706A5F8), [Hedera USDC auction](https://hashscan.io/testnet/contract/0.0.11741604), [Hedera hook](https://hashscan.io/testnet/contract/0x623Dbb789A2168B395b728E61d0e935D4e0DB735). Every bidder so far is one of our accounts.

### WalletConnect (Reown) and HashPack

**What it does.** People pay for audits, premortems and claims from HashPack. The web builds the exact x402 transfer, shows amount, payee, fee payer and validity, and asks the wallet to sign only; the facilitator submits.

**Why it is non-obvious.** `DAppSigner` signs only the first node's body, so the web freezes against one explicit node before signing.

Key files: [`web/src/lib/hedera/wallet.client.ts:28`](web/src/lib/hedera/wallet.client.ts#L28), `:151-156` `signOnly`, [`web/src/lib/x402/transfer.ts:33-34`](web/src/lib/x402/transfer.ts#L33-L34)

### Groq

**What it does.** `openai/gpt-oss-120b` rules on claims, writes the decision rationale, and matches leftover ledger entries during reconciliation. Strict JSON schema from zod, temperature 0, every answer re-parsed and bounded by code.

**Why it is non-obvious.** A live run showed the model was a bad valuer, so the chapter choice moved into code and the model only explains it. Claimant notes are fenced as untrusted data. Details in [AI_USAGE.md](AI_USAGE.md).

Key files: [`backend/src/lib/ai/groq.ts:65-73`](backend/src/lib/ai/groq.ts#L65-L73), [`backend/src/modules/chapter/guardrails.ts:72`](backend/src/modules/chapter/guardrails.ts#L72) ruling guardrails, `:125` `ruleChapter`

### paidcheck.dev

**What it does.** Before a decision, Fiduciary can pay paidcheck.dev over x402 to read the debtor's 402 independently. The result is informational; the rule uses our own test buy.

Key files: [`backend/src/modules/chapter/decision.ts:98-104`](backend/src/modules/chapter/decision.ts#L98-L104)

Live: called once, in the desk3 case on 2026-12-05. The debtor's endpoint was down, paidcheck could not read a 402, and nothing settled (`answered402: false`, no tx). No paid paidcheck call has completed yet.

## Repo layout

| Folder | What | README |
|-|-|-|
| `backend/` | Fastify API, workers, audit engine, Chapter, settlement, books, discovery | [backend/README.md](backend/README.md) |
| `contracts/` | `SuccessorShares`, `MinBidHook`, CCA scripts, fork tests | [contracts/README.md](contracts/README.md) |
| `web/` | TanStack Start console: books, audits, cases, claims, approvals, agent page | [web/README.md](web/README.md) |
| `demo-agent/` | Haiku Desk, the agent that goes bankrupt in the demo | [demo-agent/README.md](demo-agent/README.md) |
| `agent-kit-plugin/` | Hedera Agent Kit plugin, four tools | [agent-kit-plugin/README.md](agent-kit-plugin/README.md) |
| `docs/DEMO.md` | Manual test guide and demo video script | [docs/DEMO.md](docs/DEMO.md) |

## Run locally

Needs Bun 1.4+, Postgres 15+, and Foundry for contracts. Testnet keys go in `backend/.env` (gitignored); the backend refuses to start unless `HEDERA_NETWORK=testnet`.

```bash
# backend on :3700
cd backend
cp .env.example .env          # fill AUDITOR_*, TRUSTEE_*, GROQ_API_KEY, DATABASE_URL, JWT_SECRET
bun install
bun run db:deploy             # apply migrations (not db:migrate)
bun run topics                # only for a fresh deployment: creates the HCS topics
bun run dev

# web on :3200
cd web
cp .env.example .env          # VITE_API_URL, VITE_WALLETCONNECT_PROJECT_ID
bun install
bun run dev

# contracts
cd contracts
forge soldeer install
forge build
forge test
```

The demo agent and a full live case are in [docs/DEMO.md](docs/DEMO.md) Part 1 and [demo-agent/README.md](demo-agent/README.md). Commands for every test suite, with expected output, are in [AGENTS.md](AGENTS.md).

## If something is down

| Symptom | What to do |
|-|-|
| API URL times out | The backend runs on a laptop. Everything on chain is still there: use the HashScan links and mirror commands 4 and 5 in [Try it](#try-it-in-two-minutes) |
| `/health/ready` says `degraded` | The `degraded` array names the dependency (db, mirror, hedera_rpc, sepolia_rpc, groq, facilitator, hcs_topics). Only db and mirror are critical |
| Browser shows an ngrok warning page | Only for direct browser visits to the API. The web sends the skip header; `curl` is unaffected |
| A paid call fails at settle | The facilitator may be down; Blocky402 is primary and x402.org is the fallback chosen at startup. A failed settle charges nothing |
| Groq rate limit | Rulings retry on later ticks, up to 3 attempts. Audits finish without the model; unmatched entries stay UNRESOLVED |

## Architecture

```mermaid
flowchart LR
  subgraph Clients
    AG[Agents with the Agent Kit plugin]
    HD[Haiku Desk demo agent]
    WB[Web console + HashPack]
  end
  subgraph Fiduciary backend
    API[Fastify routes]
    X4[x402 seller and buyer]
    AU[Audit engine]
    CH[Chapter: enroll, watch, claims, rulings, decision]
    ST[Settlement: waterfall, HIP 551 close, CCA]
    BK[Books and self-audit]
    DB[(Postgres)]
  end
  subgraph Hedera testnet
    HCS[HCS topics]
    MN[Mirror node]
    HTS[Accounts, allowances, estates]
    EVM[ERC 8004 registries, Chainlink, CCA, MinBidHook]
  end
  subgraph Outside
    FAC[Blocky402 and x402.org facilitators]
    GQ[Groq]
    SEP[Sepolia: CCA factory, lens, Permit2]
    PC[paidcheck.dev]
  end
  AG ==> API
  HD ==> API
  WB ==> API
  API ==> X4
  X4 ==> FAC
  API ==> AU
  API ==> CH
  CH ==> ST
  AU ==> MN
  AU ==> GQ
  CH ==> GQ
  CH ==> PC
  ST ==> HTS
  ST ==> EVM
  ST ==> SEP
  AU ==> HCS
  CH ==> HCS
  BK ==> HCS
  AU ==> DB
  CH ==> DB
  ST ==> DB
  HD ==> HCS
```

## Claims and how to check them

| # | Claim | Check | Result |
|-|-|-|-|
| 1 | Fiduciary earns and spends on its own accounts | `curl -s $API/books \| jq .data.pnl.byCategory` | REVENUE:AUDIT, ENROLLMENT, CLAIM, PREMORTEM, TRUSTEE_FEE; COST:TEST_BUY, NETWORK_FEE. Every entry is on [LEDGER](https://hashscan.io/testnet/topic/0.0.11716545) |
| 2 | Outside revenue is zero, and we say so | `curl -s $API/books \| jq .data.network.externalAudits` | `0`. Self-audit `ADVERSE`, related share 100% |
| 3 | A close is atomic | mirror command 5 in [Try it](#try-it-in-two-minutes) | One ATOMICBATCH, all inners SUCCESS. The revert proof shows the opposite case rolling back |
| 4 | Rulings are public before money moves | compare consensus times of [DOCKETS 36](https://hashscan.io/testnet/topic/0.0.11716547/message/36) and the [batch](https://hashscan.io/testnet/transaction/0.0.10349667-1796501564-088532677) | Ruling at 20:11:37 UTC, close at 20:12:47 UTC on 2026-12-05 |
| 5 | The published waterfall is what was paid | `curl -s $API/chapter/cases/cmxau88ec000418gqljvlsfnb/waterfall \| jq .data.waterfallHash` | `6a8c92a5...dceb9`, the same hash as DOCKETS 39 |
| 6 | Estates refuse outside credits | `curl -s https://testnet.mirrornode.hedera.com/api/v1/accounts/0.0.11751071 \| jq .receiver_sig_required` | `true` |
| 7 | The model cannot pick the chapter | [`guardrails.ts:125`](backend/src/modules/chapter/guardrails.ts#L125); DECISION payload `overrides` | Chapter comes from `ruleChapter`; disagreeing model values are overwritten and logged |
| 8 | Fiduciary has an on-chain identity | `curl -s $API/.well-known/agent-registration.json \| jq .registrations` | `[{"agentId":245,"agentRegistry":"eip155:296:0x8004A818BFB912233c491871b3d84c89A494BD9e"}]` |
| 9 | Our hook refuses dust bids on Hedera | `backend/scripts/out/cca-hedera-usdc-proof.json` field `dust` | A 0.5 USDC bid is refused by the bid guard, and its simulation reverts `ValidationHookCallFailed` |
| 10 | Tests pass | see [AGENTS.md](AGENTS.md) | backend 748, web 69, contracts 36, demo agent 35, plugin 47 (935 passing, fork and live suites skip without RPC or a running backend) |

## What it costs

Measured on testnet at the close's Chainlink price ($0.045605 per HBAR, 2026-12-05).

| Item | Who pays | Measured | USD |
|-|-|-|-|
| Estate account create | TRUSTEE | 1.09134561 HBAR | $0.050 |
| Turnover pull | TRUSTEE | 0.00218268 HBAR | $0.0001 |
| HIP-551 close (outer plus 4 inners) | TRUSTEE | 0.03055762 HBAR | $0.0014 |
| One HCS message | AUDITOR or TRUSTEE | about 0.0114 HBAR | $0.0005 |
| Test buy of the audited agent | AUDITOR | capped at $0.10 | up to $0.10 |
| paidcheck liveness check | TRUSTEE | $0.005 list price, cap $0.05 | not yet paid |
| Groq | off-chain | free tier, about 1.25k tokens per ruling | $0 today |
| HCS-11 profile inscription | AUDITOR | 0.45213591 HBAR | $0.02 |
| CCA on Hedera, full auction (18 relayed EVM txs) | TRUSTEE | 21.907 HBAR | about $1 |

Prices: audit $1.00, premortem $0.05, enrollment $0.25, claim $0.02, trustee fee 5% of the estate capped at $100. Totals so far from `/books`: revenue $11.10, costs $5.42 (network fees $4.26, test buys $1.16), owner funding $116.08 booked as equity, not revenue.

## What is real vs simulated

| Real | Ours or simulated |
|-|-|
| Every x402 payment, HCS message, estate, batch close, auction and feedback entry above is a real testnet transaction | Every paying customer so far is one of our demo accounts. Outside revenue is $0 and our self-audit is ADVERSE |
| Audits are rebuilt from the live mirror node and tie out to the tinybar | Haiku Desk, its customers, its supplier Quill (`0.0.11716768`) and the related claimant (`0.0.11716770`) are ours |
| Rulings are live Groq calls inside code guardrails | All four cases were Chapter 7. A Chapter 11 sale to outside buyers has not happened: our rules refuse it because our scripted buyers look related, which is correct |
| CCA auctions ran on Sepolia and Hedera, including a USDC auction | All bidders are our accounts. The first Hedera auction used tUSD, a test token we issued |
| Chainlink prices, ERC-8004 registries, Blocky402 and x402.org facilitators are the public testnet deployments | Testnet HBAR and USDC have no value. Demo payments ran in HBAR because the Circle faucet failed for days (FEEDBACK F2); USDC is still offered first in every 402 |
| The API is public | It runs on a laptop behind ngrok. The web is not hosted yet |

## Security

**Agent key limits.** AUDITOR and TRUSTEE keys live only in gitignored `backend/.env`. The trustee can move an enrolled agent's money only up to the allowance the agent granted (the plugin caps it at 200 HBAR and 0 USDC unless the operator raises it), and only after a trigger. Estates accept credits only with the trustee's signature. Closes above $50 wait for the owner's CONSENT message on HCS. Admin routes need an HS256 JWT.

**Threat model.**

| Threat | Control |
|-|-|
| Builder pays itself to look profitable | Funding graph to 3 hops, timing and concentration checks, related-party share in the opinion |
| Claimant inflates or invents a claim | Cited txs must exist and involve the parties; amount capped at the class ceiling; relatedness 80+ forces SUBORDINATED |
| Prompt injection through claim notes | Notes stripped, cut to 300 chars, fenced as data; never counted as evidence |
| Model misjudges value or order | Chapter, valuations, order and fee are code; model values that disagree are overwritten and logged |
| Partial payout | HIP-551 batch: all or nothing, proven live |
| Dust or griefing on the estate | `receiverSigRequired` |
| Auction sniping or dust graduation | `MinBidHook`, required raise at full supply, winner from `BidExited` logs, strict majority for the identity |
| Test buy used for SSRF | https only, resolved IP pinned, no redirects, 10 s timeout, 256 KB cap |
| Paying to claim on a closed case | Refused before payment: 422 `CLAIMS_CLOSED` for a closed window, 404 for an unknown case |
| Overpaying a malicious 402 | Payee, fee payer, asset and price cap pinned in every client before signing |
| Spam on open topics | Persisted scan cursors; MISSED_HEARTBEATS pauses when the scan is behind |

**Audits.** No external audit. AI-run security reviews of the backend and of the CCA and Solidity code found real issues (stealable auction winner, dust graduation, topic spam stalling scans, unbound enrollment, uncapped supplier claims, a prompt-injection path) and all were fixed, with PoC tests in [`contracts/test/AuctionLifecycle.fork.t.sol:111-154`](contracts/test/AuctionLifecycle.fork.t.sol#L111-L154). A spec conformance audit is in our internal conformance review. Our notes record a clean Slither and Aderyn pass on `contracts/src` on 2026-12-05; we did not re-run it for this README.

**Limits, stated plainly.**
- The funding graph is a risk signal, not proof. A builder can launder through an exchange.
- An agent can revoke its allowance before a petition. The case still closes, but only with what reached the estate.
- The backend is one laptop. If it is off, nothing new happens, though everything already on chain stays checkable.
- The open HEARTBEATS and CONSENT topics charge no custom fee (HIP-991 not used), so spam is possible.
- One ERC-8004 feedback entry (audit `cmx9bsi0400001nw88g1uvwzu`, agent 242) points at a localhost `feedbackURI` from before the public URL existed, and that cannot be changed on chain.

## Submission

ETHGlobal Agentic Markets, December 2026. Track: Building from Scratch.

| Field | Value |
|-|-|
| Project name | Fiduciary |
| Short description | The accounting firm for AI agents: x402-paid audits on Hedera, and a fair bankruptcy when an agent fails. |
| Partner prizes | Hedera: Most Profitable Agent, Smartest DeFi Agent. Uniswap Foundation: Build with Uniswap |
| How it's made | See [The stack](#the-stack) and [Sponsor integrations](#sponsor-integrations) |
| Hedera feedback | [FEEDBACK.md](FEEDBACK.md) section 2 |
| Uniswap feedback | [FEEDBACK.md](FEEDBACK.md) U1 to U14, plus the [Uniswap feedback form](https://developers.uniswap.org/hackathon-feedback) |
| Links | Repo `TODO: GitHub URL`, video `TODO`, web `TODO`, [API](https://unabusively-poachiest-patria.ngrok-free.dev), [agent 245](https://hashscan.io/testnet/contract/0x8004A818BFB912233c491871b3d84c89A494BD9e), [LEDGER](https://hashscan.io/testnet/topic/0.0.11716545) |

**For Hedera, Smartest DeFi Agent: which part is AI.** The model rules on claims and reconciles free-form ledgers. Code decides the chapter, the valuations, the order and the fee, then executes the repayment as one HIP-551 batch.

**What existed before and what we used.** Product code started on 2026-12-04 00:00 WIB. The first commit is the Kwek Labs web and backend starter, labelled as boilerplate. Before the start we ran throwaway spikes in a scratch folder to confirm Groq, HIP-551, x402 and Chainlink work with our keys; findings are in `research/`, the code is not in this repo. Everything else was written during the event on top of the open-source libraries in [The stack](#the-stack) and the deployed Uniswap CCA, ERC-8004, Chainlink and Permit2 contracts.

## Disclaimers

Testnet only: Hedera testnet and Ethereum Sepolia. No mainnet funds are touched and testnet tokens have no value. Fiduciary is a hackathon project, not a licensed auditor, trustee or court, and an opinion is not financial advice. "Chapter 7" and "Chapter 11" are borrowed names for two settlement paths, not the US Bankruptcy Code.

## License

MIT. The `LICENSE` file is still to be added.

## AI use

Fiduciary calls a model in three places (claim rulings, decision rationale, ledger reconciliation) and one in the demo agent (haiku). Code sets every bound. We built it with Claude Code: a lead session coordinating specialised agents for research, implementation, security review, debugging and docs, with people choosing the idea, approving the architecture, holding keys and deciding what shipped. File-level detail in [AI_USAGE.md](AI_USAGE.md).
