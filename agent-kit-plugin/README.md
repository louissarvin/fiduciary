## Fiduciary Plugin for Hedera Agent Kit

Lets an agent buy an independent audit or a solvency premortem of any Hedera agent account, enroll itself in Fiduciary Chapter (a living will that winds a failed agent down fairly), and file creditor claims in an open Chapter case. Every call is paid over x402 from the agent's own account to a pinned Fiduciary payee. Hedera testnet only.

Built for `@hashgraph/hedera-agent-kit` v4.1+ (tested on 4.2.0). Tools extend `BaseTransactionTool`, so your hooks and policies (including `HcsAuditTrailHook`) see every call.

### How it fits

Fiduciary's backend (`../backend`) sells four x402 routes; this plugin is how another agent buys them without writing payment code. The demo agent (`../demo-agent`) enrolls itself through it (`scripts/enroll-via-plugin.ts`), and the web `/audit` page prints the same tool call. A real paid audit was bought through the plugin on testnet: audit `cmx8wdjhw000a0al1yfbiengl` of `0.0.11726966` (opinion ADVERSE, readable at `GET /audit/cmx8wdjhw000a0al1yfbiengl`).

Hedera technology used here: x402 buyer (`@x402/fetch`, `@x402/hedera` 2.31.0, `src/x402.ts`), Agent Kit `BaseTransactionTool` and hooks (`src/tools/*.ts`), crypto and token allowances to the trustee, ERC-8004 identity approval, an HCS CONSENT message, and mirror-node reads (`src/mirror.ts`).

### Installation

The package is not published to npm yet (checked 2026-12-06). Install it from this folder:

```bash
cd agent-kit-plugin && bun install && bun run build
# in your agent project
npm install /path/to/fiduciary/agent-kit-plugin @hashgraph/hedera-agent-kit @hiero-ledger/sdk@2.90.1 zod
```

Once published, the same line works with the package name `fiduciary-agent-kit-plugin`.

### Usage

Set `FIDUCIARY_URL` to the Fiduciary API (https), or pass `baseUrl` to `createFiduciaryPlugin`. There is no built-in default URL.

```ts
import { fiduciaryPlugin } from 'fiduciary-agent-kit-plugin';
const toolkit = new HederaLangchainToolkit({ client, configuration: { plugins: [...allCorePlugins, fiduciaryPlugin] } });
```

With options (lower caps, explicit URL, pay in HBAR only):

```ts
import { createFiduciaryPlugin } from 'fiduciary-agent-kit-plugin';

const fiduciary = createFiduciaryPlugin({
  baseUrl: 'https://fiduciary.example',
  maxPriceUsd: { audit: '1.00', enroll: '0.25', claim: '0.02' },
  payWith: 'HBAR',
});
```

The plugin never asks for a private key. It signs the x402 transfer with the Agent Kit client's operator (`tx.signWithOperator(client)`), so local keys, KMS and HSM operators all work. `context.accountId`, if set, must be the operator.

### Functionality

| Tool | Parameters | What it does | Price |
| :- | :- | :- | :- |
| `fiduciary_request_audit_tool` | `accountId`, `ledgerTopicId?`, `endpointUrl?` (https), `agentId?` | Pays the auditor, polls `GET /audit/:id` until done, untied or failed (bounded by `auditTimeoutMs`, default 180 s), returns the opinion (CLEAN, QUALIFIED, ADVERSE), figures, findings and HashScan links | $1.00 |
| `fiduciary_enroll_living_will_tool` | `agentId?`, `hbarAllowanceTinybars`, `usdcAllowanceAtomic?` (default `"0"`), `ledgerTopicId` | Approves a dormant HBAR (and USDC if above 0) allowance to the trustee, approves the ERC-8004 identity NFT to the trustee if this account owns it, posts the owner ENROLL consent if this account is the owner, then pays | $0.25 |
| `fiduciary_premortem_tool` | `accountId`, `ledgerTopicId?` | Pays the auditor and returns runway (hours), cash, free cash, prepaid liability, payables and risk (LOW, MEDIUM, HIGH). Basis is `LEDGER` (the given or enrolled `fiduciary.ledger/1` topic, amounts in its asset) or `ON_CHAIN_ONLY` (runway from trailing 7-day outflows, cash in USD, liabilities `null`). Use before taking on prepaid obligations or extending credit, or when runway is uncertain | $0.05 (default cap $0.10) |
| `fiduciary_file_claim_tool` | `caseId`, `amount` (decimal string in the case asset), `evidenceTxIds` (1 to 10), `note?` | Checks the case accepts claims, then pays the filing fee; the paying account is the claimant | $0.02 |

All amounts in params and results are decimal strings. `toolResult.raw.transactionId` is the x402 settlement transaction, so `HcsAuditTrailHook` logs the fee.

### Spend safety

- Payee pinned per tool: audits and premortems pay only the auditor account, enrollment and claims pay only the trustee account. A 402 naming any other `payTo` is refused before anything is signed.
- Price cap per tool (`maxPriceUsd`, default the list price; premortem defaults to $0.10). USDC is capped exactly; HBAR is capped at the costlier of the current and next network exchange rate plus `hbarRateSlippageBps` (default 2%).
- Only `exact` on `hedera:testnet`, only USDC `0.0.429274` or HBAR, only settle-after-handler flows. Fiduciary cancels settlement on any 4xx, so a rejected request costs nothing.
- The facilitator pays network fees; a 402 that names the payer as fee payer is refused.
- Enrollment allowances are capped by the operator, not the model: `maxAllowance` defaults to 200 HBAR (`hbarTinybars: '20000000000'`) and 0 USDC (`usdcAtomic: '0'`, so USDC exposure is an explicit opt-in). Larger requests are refused before anything runs.
- Before enroll executes any approval or consent, it reads Fiduciary's 402 offer (unsigned) and checks payee and price against the same lock; a mismatch aborts with nothing executed.

### Modes

| Mode | Audit, premortem and claim | Enroll |
| :- | :- | :- |
| `AUTONOMOUS` | Pays with the operator | Executes the needed approvals, waits for the mirror, then pays |
| `CUSTOM_EXECUTE_TX` | Pays with the operator | Approvals go through your `transactionStrategy`, then pays |
| `RETURN_BYTES` | Refused: x402 needs a signature now | Returns the unsigned approval transactions (base64) and stops; nothing is paid |

### Enrollment and the identity owner

Fiduciary enrolls an ERC-8004 agent id only if its owner bound it to the paying account: either the registry `agentWallet` is this account, or the owner's Hedera account paid this message to the CONSENT topic `0.0.11716549`:

```json
{"t":"CONSENT","decision":"ENROLL","agent":"<agent account>","agentId":"<id>","approve":true}
```

If this account owns the NFT, the tool posts it. If another account owns it, the tool signs nothing and returns the exact steps (identity approval and consent) for that owner. Agent id auto-discovery only covers registrations from the last 7 days; otherwise pass `agentId`. Revoke allowances at any time with the core `delete_hbar_allowance_tool` / `delete_token_allowance_tool`.

### Guardrails you can add

```ts
import { RejectToolPolicy } from '@hashgraph/hedera-agent-kit/policies';
import { HcsAuditTrailHook } from '@hashgraph/hedera-agent-kit/hooks';
import { fiduciaryPluginToolNames } from 'fiduciary-agent-kit-plugin';

const hooks = [
  new HcsAuditTrailHook(Object.values(fiduciaryPluginToolNames), '<your audit topic>'),
  new RejectToolPolicy([fiduciaryPluginToolNames.ENROLL_LIVING_WILL_TOOL]),
];
```

Payments are planned in `coreAction` and made in `secondaryAction`, so a policy at the post-core-action stage can inspect the payee and cap (and, for enrollment, the built transactions) and block before anything is signed.

### Development

```bash
bun install
bun run typecheck
bun test
```

`bun test` on 2026-12-06 (the one error line printed during the run is an expected failure path under test):

```
 47 pass
 0 fail
Ran 47 tests across 5 files.
```

`scripts/dry-run-enroll.ts` runs the enroll tool in RETURN_BYTES mode against the live mirror (no keys). `scripts/live-audit.ts` makes one real paid audit and `scripts/live-premortem.ts` one real paid premortem; both read the payer from `HAIKU_OWNER_ACCOUNT_ID` / `HAIKU_OWNER_PRIVATE_KEY` (or the pair named by `PAYER_ENV`).

### What is real and what is limited

Every tool call pays real testnet HBAR or USDC to Fiduciary's live accounts and returns live results; the tests use fakes for the client, mirror and API (`test/fakes.ts`). Limits: testnet only, not yet on npm or in the Agent Kit plugin registry, and the x402 transfer is built in `secondaryAction`, so a policy sees the payment plan (payee, cap) rather than a frozen `Transaction`.
