import { env, NETWORK, USDC_DECIMALS, USDC_TOKEN_ID } from '../../config/main-config.ts';
import { paidCatalog } from '../../lib/x402/server.ts';
import { publicHttpsHost, resourceUrl, UCP_VERSION } from './identity.ts';

const X402_HEDERA_SPEC = 'https://github.com/x402-foundation/x402/blob/main/specs/schemes/exact/scheme_exact_hedera.md';

/** Stable handler entry id; clients select the handler by this, since its key follows the host. */
export const UCP_HANDLER_ID = 'x402_hedera_testnet';

/**
 * UCP namespace authority: our PUBLIC_URL host with its labels reversed (overview "Derivation algorithm", step 3),
 * so a future `schema` served from that host binds. No registered domain (dev): `localhost`, which RFC 6761 lets nobody claim.
 */
export const ucpAuthority = (publicUrl = env.PUBLIC_URL) => publicHttpsHost(publicUrl)?.split('.').reverse().join('.') ?? 'localhost';

/** UCP business profile (schema tag v2026-08-25: profile.json#/$defs/business_schema); `config` is free-form per the schema. */
export function ucpProfile(publicUrl = env.PUBLIC_URL) {
  const base = publicUrl.replace(/\/$/, '');
  const routes = paidCatalog(base);
  const authority = ucpAuthority(publicUrl);
  return {
    ucp: {
      version: UCP_VERSION,
      services: {
        [`${authority}.agents`]: [
          { version: UCP_VERSION, spec: `${base}/.well-known/agent-registration.json`, transport: 'rest', endpoint: base },
        ],
      },
      payment_handlers: {
        [`${authority}.x402.exact`]: [
          {
            id: UCP_HANDLER_ID,
            version: UCP_VERSION,
            spec: X402_HEDERA_SPEC,
            config: {
              x402Version: 2,
              scheme: 'exact',
              network: NETWORK,
              facilitator: env.X402_FACILITATOR_URL,
              // Each route accepts USDC at the USD price or HBAR at the hourly network rate for the same USD amount.
              assets: [
                { asset: USDC_TOKEN_ID, symbol: 'USDC', decimals: USDC_DECIMALS },
                { asset: '0.0.0', symbol: 'HBAR', decimals: 8 },
              ],
              resources: routes.map((r) => ({
                name: r.serviceName,
                method: r.route.split(' ')[0],
                url: resourceUrl(base, r.path),
                priceUsd: r.price.usd,
                payTo: r.payTo,
                description: r.description,
              })),
            },
          },
        ],
      },
    },
  };
}
