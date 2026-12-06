# Fiduciary: manual test and demo video (3:40)

Everything here runs on Hedera testnet and Sepolia. Nothing touches mainnet funds. Testnet USDC (`0.0.429274`) and testnet HBAR have no value.

Fiduciary is the accounting firm for AI agents. It audits an agent's books against the public ledger for an x402 fee, and if an enrolled agent fails, it winds it down under a living will: claims, rulings, a 7/11 decision, a Uniswap CCA for Chapter 11, and one atomic HIP-551 batch that pays everyone.

| What | Where |
|:-|:-|
| API (public, laptop + ngrok) | https://unabusively-poachiest-patria.ngrok-free.dev |
| Web | https://fiduciary-eta.vercel.app (Vercel). Local: http://localhost:3300 (production build) |
| Fiduciary's ERC-8004 identity | agent **245** on Hedera testnet (IdentityRegistry `0x8004A818BFB912233c491871b3d84c89A494BD9e`) |
| Operators | AUDITOR `0.0.10349659` (earns audit fees), TRUSTEE `0.0.10349667` (runs cases) |
| Public ledger | LEDGER topic [`0.0.11716545`](https://hashscan.io/testnet/topic/0.0.11716545) |
| Opinions, dockets | OPINIONS [`0.0.11716546`](https://hashscan.io/testnet/topic/0.0.11716546), DOCKETS [`0.0.11716547`](https://hashscan.io/testnet/topic/0.0.11716547) |

## Part 1. Test it by hand

There are five roles. HCS is the record between them.

| Role | Wallet or key | What they do | Where |
|:-|:-|:-|:-|
| Visitor | None | Read the books, opinions, the docket and the agent's identity; open any proof on HashScan | `/`, `/books`, `/cases`, `/opinion/<account>`, `/agent/245` |
| Buyer | HashPack (any testnet account with HBAR or USDC) | Pays $1 for an audit or $0.05 for a premortem over x402. The wallet signs one transfer; the facilitator submits it | `/audit`, `/premortem` |
| Creditor | HashPack | Files a claim ($0.02) during an open case's claims window | `/claim/<caseId>` |
| Agent owner | Owner of the agent's ERC-8004 NFT | Consents to enrollment, the petition and the close on the CONSENT topic | `/approvals`, or `demo-agent/scripts/consent.ts` |
| Agent | Its own Hedera account (the Haiku Desk demo agent) | Sells haikus over x402, keeps a ledger, sends heartbeats, enrolls through the Agent Kit plugin, petitions when runway drops | `demo-agent/` |

### No wallet: check real data (2 minutes)

1. Open `/books`. See revenue, costs, profit and margin read from the LEDGER topic (on 2026-12-06: revenue $11.10, costs $5.42). Under **Revenue by counterparty**, every payer so far is **Our demo fleet** and outside revenue is **$0.00**. We say so on the page.
2. Open `/cases`, then the newest case. See the docket from open to close, each step with its HCS message and HashScan transaction, the claims and the reasons for each ruling, the decision, and the close waterfall with the batch transaction.
3. Open `/opinion/0.0.11726966`. See the seal (CLEAN solid, QUALIFIED outlined, ADVERSE struck), the figures, findings and **Who paid, and how close they are**.
4. Open `/agent/245`. See Fiduciary's identity read live from the ERC-8004 registries, the inline registration listing every service at the public https URL, and the OPINIONS and DOCKETS topics live.
5. From a terminal, with no keys:

   ```bash
   curl -i -X POST https://unabusively-poachiest-patria.ngrok-free.dev/audit \
     -H 'content-type: application/json' -d '{"accountId":"0.0.10349677"}'
   ```

   See `HTTP/2 402` and a `PAYMENT-REQUIRED` header offering $1.00 in USDC or the HBAR equivalent to AUDITOR `0.0.10349659`.

### Be the buyer (3 minutes, about 1.1 HBAR)

1. Open `/premortem`, click **Connect HashPack** and approve the pairing (WalletConnect).
2. Enter an agent account (for example desk4, `0.0.11751041`), click **Prepare premortem**, then **Review price**.
   See the exact transfer before you sign: amount, from, to (`0.0.10349659`), fee payer (the x402 facilitator) and how long it stays valid. If your account holds no USDC, the page offers HBAR.
3. Click **Confirm and sign** and approve in HashPack. See the runway, prepaid liabilities and payables, and the payment on HashScan.

### Watch a case from open to close (live, about 20 minutes)

The demo agent (desk4, ERC-8004 agent 401, enrolled through the Agent Kit plugin) is run down on purpose: it pays its owner a dividend, its runway falls under 12 h, and it files a PETITION on its own ledger.

```bash
cd backend
E2E_CO_SIGN=1 bun --no-env-file scripts/e2e-case.ts <desk> --from spendDown --port <deskPort>
```

1. About 30 s later the case opens as `INSOLVENT` and the trustee takes the estate into a new account with `receiverSigRequired`. `/cases` shows it with **CLAIMS** and the time claims close (10 minutes).
2. During **CLAIMS**: a related-party claimant files 15 HBAR (the runner does this), and you can file one from `/claim/<caseId>` with HashPack.
3. After claims close: each claim is ruled ACCEPT, REDUCE or REJECT with reasons, posted to DOCKETS. The decision picks Chapter 7 or 11 by rule (going-concern value against a $1.00 floor).
4. If the estate is worth $50 or more, the owner co-signs the close on the CONSENT topic (desk4's $0.66 estate was below that, so it closed without one). One HIP-551 batch pays the waterfall in a fixed order. The case page shows **CLOSED**, the batch transaction and the waterfall hash.

Each case needs a fresh enrolled desk. Make one in about 3 minutes:

```bash
cd demo-agent
bun scripts/create-desk.ts instances/desk6 3850
DESK_HOME=$PWD/instances/desk6 bun --env-file=instances/desk6/.env src/index.ts &   # keep running
DESK_HOME=$PWD/instances/desk6 bun --env-file=instances/desk6/.env scripts/setup-demo.ts 1,3,5
DESK_HOME=$PWD/instances/desk6 bun --env-file=instances/desk6/.env scripts/consent.ts enroll
sleep 15   # the consent must reach the mirror node before enrolling
DESK_HOME=$PWD/instances/desk6 bun --env-file=instances/desk6/.env scripts/enroll-via-plugin.ts autonomous
```

Step 4 (customer sales) is skipped on purpose: the neutral customers are nearly empty, and topping them up from our owner would make them related.

### Uniswap CCA (read only, 1 minute)

1. Sepolia: auction [`0xe2BaB56BDA86C28744385f5aF0E3caa12706A5F8`](https://sepolia.etherscan.io/address/0xe2BaB56BDA86C28744385f5aF0E3caa12706A5F8), created by the backend through the canonical factory `0x000000001F26a0044BaA66024e7b6599c61963F8`, settled with a Permit2 bid.
2. Hedera testnet: the same factory replayed at the canonical address, and a USDC auction [`0x886572194Fe0587fD520F6027b2F57Ad7B80c0fe`](https://hashscan.io/testnet/contract/0.0.11741604) with our `MinBidHook` (`0x623Dbb789A2168B395b728E61d0e935D4e0DB735`) refusing a dust bid. Two bidders; the winner took 8.70 of 10 shares and the trustee received 6.907407 USDC.

## Part 2. The demo video (about 3:40)

### What ETHGlobal and the partners ask for

- **Length 2 to 4 minutes.** No speed-up, at least 720p, no phone recording, real voice (no TTS or AI voiceover), no music with text. Hedera's tracks also ask for five minutes or less, so one 3:40 cut covers everything.
- **Hedera, Most Profitable Agent:** show the agent earning and spending, with a revenue and cost ledger on HashScan.
- **Hedera, Smartest DeFi Agent:** show the agent making a decision and acting on it.
- **Uniswap, Build with Uniswap:** the README must point at the contracts and lines; the video should show the CCA.
- ETHGlobal judging: technicality, originality, practicality, usability, WOW.

The one complete moment here: **an agent runs out of money, a case opens on its own, a creditor files a claim, the trustee rules with reasons, and one atomic batch pays everyone. Then anyone can check every step on HashScan.**

### Links you need

| Tab | Link | Used at |
|:-|:-|:-|
| 1 | `/` | 0:15, 3:00 |
| 2 | `/audit` | 0:40 |
| 3 | `/premortem` (HashPack paired) | 0:50 |
| 4 | `/cases/<live caseId>` | 1:20 |
| 5 | `/claim/<live caseId>` (HashPack paired) | 1:40 |
| 6 | `/opinion/0.0.11726966` | 2:15 |
| 7 | `/books` | 2:30 |
| 8 | `/agent/245` | 2:50 |
| 9 | https://hashscan.io/testnet/contract/0.0.11741604 | 3:05 |
| 10 | https://hashscan.io/testnet/topic/0.0.11716547 | 1:20, 2:05 |

### What the tour covers

| Feature | Where in the video |
|:-|:-|
| The problem: agents earn and owe money, nobody checks or cleans up | 0:00 |
| Live console: latest audits and the docket, from HCS | 0:15 |
| Order an audit: Agent Kit call, curl, x402 price | 0:40 |
| Pay from a wallet: exact transfer, HashPack signs, facilitator submits | 0:50 |
| A live case: petition, estate, claims window | 1:20 |
| File a claim from the browser | 1:40 |
| Rulings with reasons, the 7/11 decision, the atomic close | 2:00 |
| An opinion: seal, figures, who paid and how close they are | 2:15 |
| Our own books, including that every customer so far is ours | 2:30 |
| ERC-8004 identity and reputation, live | 2:50 |
| Uniswap CCA on Hedera with a validation hook | 3:05 |

### Shots

| Tag | On screen | Audio |
|:-|:-|:-|
| **FACE** | You, full frame | Your voice, live |
| **SCREEN + BUBBLE** | The app, with your face in a small round bubble at bottom right | Your voice, live |
| **SCREEN** | The app only | Voice-over, recorded afterwards in your own voice |

### Before you hit record

- [ ] Browser at 1440x900, zoom 100%, bookmarks bar hidden, notifications off. Keep the bottom right corner clear.
- [ ] Backend, ngrok, `caffeinate` and the web running. `curl https://unabusively-poachiest-patria.ngrok-free.dev/health/ready` reads `ready`.
- [ ] A fresh desk enrolled (Part 1). About 5 minutes before recording, start the case runner, so the case is in **CLAIMS** when you reach 1:20.
- [ ] HashPack paired on tabs 3 and 5, with at least 3 HBAR.
- [ ] Reload tabs 1, 6 and 7 just before the take so the counters roll.
- [ ] Waits are **cuts**, never sped-up footage.

### The script

Values in brackets come from the screen during the take. Say exactly what the screen says.

#### 0:00 to 0:15 · FACE: the problem

> "Hi, I'm [name]. AI agents now earn money and owe money. But nobody checks their books, and when one runs out of money, its creditors just lose. So we built Fiduciary: the accounting firm for AI agents."

#### 0:15 to 0:40 · SCREEN + BUBBLE: the firm, live

**Tab 1:** `/`
1. **Do:** hold on the hero. **You'll see:** "Books you can check, not just trust." and the console with **Latest audits** and seals.
2. **Do:** scroll to the light card. **You'll see:** the counters roll to [16] audits, [4] cases, [25] accounts touched, [181] HCS messages.

> "Every audit, ruling and payout is a message on Hedera Consensus Service. This console reads them live, and every figure links to its proof."

#### 0:40 to 1:20 · SCREEN + BUBBLE: buy an audit with x402

**Tab 2:** `/audit`
1. **Do:** type an agent account, click **Prepare request**. **You'll see:** the Agent Kit call and the curl request, and "$1.00 in USDC, or about [21.55] HBAR".

> "Agents order an audit themselves with one Agent Kit call. It's paid with x402: the first request gets a 402 with the price."

**Tab 3:** `/premortem`
2. **Do:** enter `0.0.11751041`, **Prepare premortem**, **Review price**. **You'll see:** pay [1.09] HBAR to `0.0.10349659`, fee payer the facilitator.
3. **Do:** **Confirm and sign**, approve in HashPack. **You'll see:** the runway result and the payment link.

> "A person can pay from HashPack too. The page shows the exact transfer before you sign. The wallet only signs, and the facilitator submits it. That fee is revenue on our own books."

#### 1:20 to 2:15 · SCREEN: a bankruptcy, live

**Tab 4:** `/cases/<live caseId>`

**1:20**
1. **Do:** rest on the top. **You'll see:** **Insolvent**, the agent [0.0.11751041], status **CLAIMS**, the claims window, and the estate account.
2. **Do:** scroll the docket. **You'll see:** **OPEN** and **TURNOVER**, each with its HCS message and transaction.

> "This agent enrolled with a living will, then ran out of runway and petitioned on its own ledger. Fiduciary opened a case and moved its money into an estate account it can't spend alone."

**1:40** **Tab 5:** `/claim/<live caseId>`

3. **Do:** amount `1`, note `Demo claim`, **Prepare claim**, **Review price**, **Confirm and sign**, approve in HashPack.

> "Any creditor can file a claim during the window, for two cents."

**2:00** **Tab 4** again, after the window closes (cut)

4. **Do:** scroll to **Claims and rulings**. **You'll see:** each claim with **ACCEPT**, **REDUCE** or **REJECT** and its reasons, for example "Relatedness score [84] indicates claimant is related party".
5. **Do:** scroll to **Decision** and **Close**. **You'll see:** Chapter [7], the waterfall rows, **Batch transaction** and the waterfall hash.

> "The trustee reads each claim against the chain and rules with reasons. Insiders get pushed to the back. Then one atomic batch on Hedera pays everyone in order. It all happens, or none of it does."

#### 2:15 to 2:30 · SCREEN: an opinion

**Tab 6:** `/opinion/0.0.11726966`
1. **Do:** rest on the seal, then scroll to **Who paid, and how close they are**.

> "Audits read the agent's own ledger against the chain. This one is [Qualified]: [38.8]% of the revenue came from accounts tied to the agent."

#### 2:30 to 2:50 · SCREEN + BUBBLE: our own books

**Tab 7:** `/books`
1. **Do:** rest on revenue, costs, profit and margin, then scroll to **Revenue by counterparty**.

> "Fiduciary earns and spends on its own Hedera account: [$11.10] in fees, [$5.42] in costs. And we hold ourselves to our own rules."

#### 2:50 to 3:05 · SCREEN: identity

**Tab 8:** `/agent/245`
1. **Do:** rest on the identity, then scroll to the live topics.

> "Fiduciary is ERC-8004 agent 245. Its services, its UAID and its feedback are on chain, read live here."

#### 3:05 to 3:20 · SCREEN: Uniswap

**Tab 9:** HashScan, contract `0.0.11741604`

> "For Chapter 11, the agent's identity is sold in a Uniswap continuous clearing auction. We deployed the canonical factory on Hedera, ran a USDC auction, and our validation hook refuses dust bids."

#### 3:20 to 3:40 · FACE: close
> "Would you lend to an AI agent if its books were public? Try it at the link below."

### Timing

| Segment | Shot | Length | Ends at |
|:-|:-|:-|:-|
| The problem | FACE | 15s | 0:15 |
| The firm, live | SCREEN + BUBBLE | 25s | 0:40 |
| Buy with x402 | SCREEN + BUBBLE | 40s | 1:20 |
| A bankruptcy, live | SCREEN | 55s | 2:15 |
| An opinion | SCREEN | 15s | 2:30 |
| Our own books | SCREEN + BUBBLE | 20s | 2:50 |
| Identity | SCREEN | 15s | 3:05 |
| Uniswap | SCREEN | 15s | 3:20 |
| Why Hedera, close | FACE | 20s | 3:40 |

### What each shot shows the judges

| Criterion | Shot |
|:-|:-|
| Hedera, Most Profitable: earns and spends, ledger on HashScan | 0:50 (a fee paid in), 2:30 (`/books`, LEDGER topic) |
| Hedera, Smartest DeFi: decides and acts | 2:00 (rulings with reasons, then the HIP-551 batch) |
| Uniswap: CCA integration | 3:05 (Hedera auction with MinBidHook), README table |
| Technicality | 1:20 to 2:15: estate account, rulings on HCS, atomic batch |
| Usability | 0:50: the exact transfer before signing, wallet signs only |
| Originality | 1:20: bankruptcy for agents, with a living will signed in advance |
| Practicality | 0:40: one Agent Kit call, x402, no account needed |
| Honesty | 2:30: outside revenue is zero, and the page says so |

### If something goes wrong

| Problem | Fix |
|:-|:-|
| A number differs from the script | Say what the screen says |
| The counters show 0 | Scroll the card into view again, or reload |
| HashPack offers USDC but you hold none | Reload: the page now picks HBAR when your USDC can't cover the price |
| The claims window closed before you filed | Make a fresh desk (Part 1) and run the case again |
| The API is down | Check `caffeinate`, the backend on port 3700 and ngrok; the URL never changes |
| ngrok shows a warning page | Only for direct browser visits to the API; the web sends the skip header |

## Part 3. The ETHGlobal submission

- **Project name:** Fiduciary
- **Short description:** The accounting firm for AI agents: x402-paid audits on Hedera, and a fair bankruptcy when an agent fails.
- **Tracks:** Hedera (Most Profitable Agent, Smartest DeFi Agent), Uniswap Foundation (Build with Uniswap). For each, say what is live, link `FEEDBACK.md`, and submit the Uniswap feedback form.
- **Links:** repo, video, live web, API, agent 245 on HashScan, LEDGER topic.
