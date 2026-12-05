# Web API additions

Every response uses the standard envelope: `{ success, error: { code, message } | null, data }`. Money values are 6 dp decimal strings (`"1.500000"`) or integer micro-USD strings (`*UsdMicro`). Block numbers and big integers are strings.

## GET /chapter/cases/:id/auction

Adds `history` next to `latest`:

```ts
history: { block: string; priceUsdcPerShare: string; raisedUsdc: string; at: string /* ISO */ }[]
```

The 500 newest snapshots, oldest first. The auctioneer takes one snapshot a minute while the auction is live. Values are USD, converted with the pinned currency's decimals when the snapshot is written. History is cached for 15 s per auction. It is `[]` before the first snapshot.

## GET /books (30 s cache)

Adds `pnl.byCounterparty`:

```ts
byCounterparty: { account: string; relation: 'external' | 'demo' | 'self'; revenueUsdMicro: string; entries: number }[]
```

REVENUE ledger entries grouped by payer, largest first, capped at 100. `self` means a Fiduciary operator (AUDITOR, TRUSTEE). `demo` means the demo-account closure: DEMO_ACCOUNTS plus the Haiku Desk and its owner, and any account they created or first funded, up to 3 hops.

## GET /opinion/:accountId

Returns the latest audit with status `done` or `untied` for the account, newest `finishedAt` first. The body has the same shape as `GET /audit/:id`. The response is `404 OPINION_NOT_FOUND` when the account has no such audit.

## GET /audits?account=0.0.N&limit=20&cursor=

`limit` ranges from 1 to 50 and defaults to 20. `cursor` is opaque: pass back the `nextCursor` you received. Unknown query params return 400.

```ts
{
  items: {
    id: string; account: string; source: 'PAID' | 'SELF';
    status: 'queued' | 'running' | 'done' | 'untied' | 'failed';
    opinion: string | null; createdAt: string; finishedAt: string | null;
    links: { self: string; feeTx: string | null; opinionMessage: string | null };
  }[];
  nextCursor: string | null;
}
```

Items are newest first. Unpaid (`PENDING_PAYMENT`) requests are never listed. The payer is never exposed.

## GET /agents/:agentId (60 s cache, 30/min per IP)

These are server-side ERC-8004 reads on Hedera testnet (chain 296). `agentId` is a canonical decimal uint256.

```ts
{
  agentId: string;
  registry: string;                                   // eip155:296:0x8004A8...
  owner: { evm: string; account: string | null };     // account from the mirror node, null if unknown
  agentWallet: { evm: string; account: string | null } | null;  // null when unset or cleared
  agentUri: string | null;                            // only for non-data URIs (https, ipfs): fetch it yourself
  registrationSource: 'data-uri' | 'external' | 'none';
  registration: {
    type, name, description: string | null; image: string | null /* https or ipfs only */;
    services: { name, endpoint, version: string | null }[];
    x402Support: boolean | null; active: boolean | null;
    registrations: { agentId: string | null; agentRegistry: string | null }[];
    supportedTrust: string[];
  } | null;                                           // decoded from a data: agentURI only
  reputation: {
    client: string;                                   // Fiduciary's AUDITOR EVM address
    count: string; summaryValue: string; summaryValueDecimals: number;
    average: string | null;                           // null when count is 0
  } | null;                                           // null if the read failed
  readAt: string;
}
```

Error codes: `404 AGENT_NOT_FOUND` when `ownerOf` reverts, `502 CHAIN_UNAVAILABLE` when the RPC fails (not cached), `400` for a bad id.

Registration fields are set by the agent's owner. Escape them, and never render them as HTML.

## CORS

- Production allows the `WEB_URL` origin plus each `WEB_ORIGINS` entry. `WEB_ORIGINS` is a comma list of exact origins such as `https://a.example,http://localhost:5173`. An entry with a path or wildcard fails startup.
- Outside production, any origin is reflected.
- Allowed methods are GET, HEAD and POST. Preflights are cached for 600 s.
- Allowed request headers: `Content-Type`, `Authorization`, `PAYMENT-SIGNATURE` (x402 v2), `X-PAYMENT` (v1), and `Access-Control-Expose-Headers` (@x402/fetch sets it on the paid retry).
- Exposed response headers: `PAYMENT-REQUIRED`, `PAYMENT-RESPONSE`, `X-PAYMENT-RESPONSE`, `Retry-After`.
