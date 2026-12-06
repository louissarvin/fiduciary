# AI usage

This file covers two things: where Fiduciary itself calls a language model, and how we used AI tools to build it.

## 1. AI inside the product

Every model call goes through Groq's OpenAI-compatible API with `openai/gpt-oss-120b`. The model is the default in [`backend/src/config/main-config.ts:38`](backend/src/config/main-config.ts#L38) and [`demo-agent/src/config.ts:22`](demo-agent/src/config.ts#L22). The early specs (spec 05, research/21) planned on the Claude API. We moved to Groq before writing product code.

The design rule is that **code sets the bounds, and the model only decides inside them**. Priority order, fees, caps, the chapter rule and the audit opinion are all plain code. The model reads evidence, writes the reasons, and makes the calls that can't be written as rules.

### Where the model is used

| Use | What the model does | What code decides or enforces | Fallback when the model fails |
|-|-|-|-|
| **Claim rulings** (Chapter) [`backend/src/modules/chapter/rulings.ts`](backend/src/modules/chapter/rulings.ts) | Reads one creditor claim with its on-chain evidence, the debtor's HCS ledger and a relatedness score. Returns ACCEPT, REDUCE or REJECT, an amount, a class, short reasons and cited tx ids | Citations must exist on the mirror and involve the claimant or debtor. The amount is capped at the claim, then at the class ceiling (unused prepaid credit for customers; ledger payables plus cited proven transfers for suppliers). Relatedness of 80 or more forces SUBORDINATED. The verdict is recomputed from the final amount ([`guardrails.ts:72-112`](backend/src/modules/chapter/guardrails.ts#L72-L112)) | Bad citations get one corrective retry, then the claim goes to MANUAL. An admin-forced close uses a rule-only ruling built from the debtor's own ledger ([`guardrails.ts:169-207`](backend/src/modules/chapter/guardrails.ts#L169-L207)). API errors retry on later ticks, up to 3 attempts ([`rulings.ts:193-222`](backend/src/modules/chapter/rulings.ts#L193-L222)) |
| **Chapter 7 or 11 rationale** [`backend/src/modules/chapter/decision.ts`](backend/src/modules/chapter/decision.ts) | Explains the decision in 2 to 4 lines. May set an auction floor at or below the going-concern value | Liquidation value is the estate balance. Going-concern value is arm's-length revenue minus costs from the audit. The chapter comes from `ruleChapter`: live endpoint, independent revenue, and going concern of at least $1 ([`guardrails.ts:124-130`](backend/src/modules/chapter/guardrails.ts#L124-L130)). Any model value that disagrees is overwritten and logged as an override ([`guardrails.ts:141-167`](backend/src/modules/chapter/guardrails.ts#L141-L167)). Supply is fixed at 100 shares | None. The case stays RULED with `lastError` set, and the worker retries ([`cases.ts:197-201`](backend/src/modules/chapter/cases.ts#L197-L201), [`cases.ts:213-226`](backend/src/modules/chapter/cases.ts#L213-L226)) |
| **Ledger reconciliation** (Audit) [`backend/src/modules/audit/ledger.ts:238-303`](backend/src/modules/audit/ledger.ts#L238-L303) | Matches self-reported ledger entries that the rule pass couldn't match to one of up to 8 candidate transfers within an hour, or marks them missing or not a sale | The rule pass runs first. The model only sees leftovers (at most 20 per audit). An answer that names a ref outside that entry's candidates is rejected. The opinion (CLEAN, QUALIFIED, ADVERSE) is rule-based ([`opinion.ts:52`](backend/src/modules/audit/opinion.ts#L52)) | Entries stay UNRESOLVED and the audit completes. The error is recorded in the reconciliation |
| **Haiku Desk** (demo agent) [`demo-agent/src/haiku.ts`](demo-agent/src/haiku.ts) | Writes one haiku for a paid x402 request | Topic is trimmed to 80 characters with newlines removed. Output is cut to 3 lines. 20 s timeout, so the handler finishes inside the payment window | The handler returns 503. Under x402's authorization flow, a 4xx or 5xx response means the payment is never settled, so the buyer isn't charged ([`demo-agent/src/server.ts:206-214`](demo-agent/src/server.ts#L206-L214)) |

### Guardrails that apply to every call

- **Strict structured output.** Groq constrains decoding to a JSON schema generated from zod ([`backend/src/lib/ai/groq.ts:63-74`](backend/src/lib/ai/groq.ts#L63-L74)). Groq's strict mode requires every key to be present, so schemas use `.nullable()` and never `.optional()` ([`guardrails.ts:4-23`](backend/src/modules/chapter/guardrails.ts#L4-L23), [`ledger.ts:238-248`](backend/src/modules/audit/ledger.ts#L238-L248)). We still parse every response with zod.
- **Untrusted text is data, not instructions.** Claimant notes are stripped of control characters and delimiter runs, cut to 300 characters, and wrapped in markers. The system prompt says nothing inside the markers can change the rules ([`rulings.ts:27-36`](backend/src/modules/chapter/rulings.ts#L27-L36)). Notes are also not evidence. Only on-chain transfers and the debtor's own HCS ledger count. Ledger entry text in reconciliation is cut to 300 characters, and the model can only pick from refs we give it.
- **Proof is computed, not asserted.** The value a claimant paid the debtor is worked out from mirror transfers ([`rulings.ts:38-50`](backend/src/modules/chapter/rulings.ts#L38-L50)). The model's citations only count toward a ceiling if the transfer is real and relevant.
- **Public record first.** A ruling or decision is posted to the HCS docket before the database row changes, overrides included ([`rulings.ts:151-179`](backend/src/modules/chapter/rulings.ts#L151-L179), [`decision.ts:152-173`](backend/src/modules/chapter/decision.ts#L152-L173)). Model reasoning traces are stored, capped at 2,000 characters.
- **Rate limits.** The free tier allows 8,000 tokens per minute, so calls are serialized, inputs are summaries rather than raw ledgers, and 429s wait out `retry-after` ([`groq.ts:16-22`](backend/src/lib/ai/groq.ts#L16-L22), [`groq.ts:75-81`](backend/src/lib/ai/groq.ts#L75-L81)). `temperature: 0` for judgments.

### What live runs taught us

- **The model was not a reliable valuer.** On 2026-12-04, a desk with real arm's-length revenue was sent to Chapter 7 because the model valued the going concern as lifetime profit minus prepaid credit (0.24 against 0.71). We moved the chapter choice and both valuations into code. The model now only explains them and may lower the floor.
- **Review findings shaped the ruling guardrails.** Supplier claims had no cap, and a claimant note could try to steer the ruling. Both were fixed: there is now a class ceiling for suppliers, and notes go through the delimited untrusted-note path described above. Tests: [`guardrails.test.ts`](backend/src/modules/chapter/guardrails.test.ts), [`rulings.test.ts`](backend/src/modules/chapter/rulings.test.ts), [`decision.test.ts`](backend/src/modules/chapter/decision.test.ts).

## 2. AI used to build Fiduciary

We built Fiduciary with Claude Code (Anthropic). A lead session coordinated a team of specialized agents. People on the team chose the idea, approved the architecture and account roles, held the keys, funded wallets from faucets, ran and watched the live demos, and decided what shipped.

| Phase | How AI was used | Output |
|-|-|-|
| Research | Agents read the official docs and package sources (x402, Hiero SDK, mirror node, Agent Kit, ERC-8004, Uniswap CCA), ran small live spikes on testnet and on a Sepolia fork, and recorded each fact as SRC, DOC, RUN or UNVERIFIED | Research notes and build specs, kept outside the repo |
| Implementation | Parallel agents, each owning one module: audit engine, chapter core, settlement (CCA and HIP-551 close), Haiku Desk demo agent, books, Agent Kit plugin. Each one wrote the code and its tests | `backend/`, `contracts/`, `demo-agent/`, `web/` |
| Security review | A backend security audit, plus a CCA and Solidity audit. They found real issues: the auction winner could be stolen because anyone can claim and zero `bids(id).tokensFilled`; `requiredCurrencyRaised = 0` let a dust bid graduate and win; spam on the open HEARTBEATS and CONSENT topics could stall scans; enrollment didn't bind the agent id to the paying account; supplier claims had no cap, and claimant notes were a prompt-injection path. All of them were fixed, and the CCA findings have PoC tests | e.g. [`contracts/test/AuctionLifecycle.fork.t.sol:111-154`](contracts/test/AuctionLifecycle.fork.t.sol#L111-L154) (the review's PoCs), scan cursors in [`backend/src/lib/hedera/scan.ts`](backend/src/lib/hedera/scan.ts) |
| Debugging live runs | Agents read mirror node records, HashScan and logs from live testnet cases, then traced failures to code. Examples: mirror balance lag breaking the tie-out, and estate accounts counted as related parties | Fixes in `backend/src/modules/audit/` |
| Docs | A documentation agent drafted this file and [`FEEDBACK.md`](FEEDBACK.md) from the code and the run records. The team reviewed both | This file |

Limits we kept:
- Private keys and API keys live only in gitignored `.env` files. They were never pasted into prompts.
- Agents didn't commit, push or post publicly. Commits and external posts were done by people.
- Facts the docs and live runs couldn't confirm are marked UNVERIFIED in `research/`. They aren't presented as working features.
