import { env, ERC8004_IDENTITY, HEDERA_CHAIN_ID } from '../../config/main-config.ts';
import { AUDITOR, TRUSTEE } from '../../lib/hedera/operators.ts';
import { paidCatalog } from '../../lib/x402/server.ts';
import ipaddr from 'ipaddr.js';
import { z } from 'zod';
import { createUaid } from './uaid.ts';
import { hcs11AccountMemo, hcs1Hrl } from './hcs1.ts';

export const AGENT_REGISTRY = `eip155:${HEDERA_CHAIN_ID}:${ERC8004_IDENTITY}`;
export const REGISTRATION_TYPE = 'https://eips.ethereum.org/EIPS/eip-8004#registration-v1';
export const UCP_VERSION = '2026-08-25';
const NAME = 'Fiduciary';
const VERSION = '1.0.0';
const DESCRIPTION =
  'Auditor and bankruptcy trustee for AI agents on Hedera testnet. Audits an agent\'s books against the ledger and its payers, ' +
  'reports runway, and winds failed agents down under a living will with a fixed creditor waterfall. Paid per call via x402 (USDC or HBAR).';
// HCS-11 AIAgentCapability: 10 transaction analytics, 14 compliance, 15 fraud detection, 16 multi-agent coordination.
const SKILLS = [10, 14, 15, 16];

const baseUrl = (publicUrl = env.PUBLIC_URL) => publicUrl.replace(/\/$/, '');
/** Absolute resource URL with `:param` written as an RFC 6570 `{param}` template. */
export const resourceUrl = (base: string, path: string) => `${base}${path.replace(/:(\w+)/g, '{$1}')}`;
const httpsHost = (publicUrl: string) => (publicUrl.startsWith('https://') ? new URL(publicUrl).host : undefined);

/** Hostname of an https URL on a registered domain (UCP authority rule: 2+ labels, no IP literal, no localhost); else undefined. */
export function publicHttpsHost(url: string) {
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    return undefined;
  }
  const host = u.hostname.toLowerCase().replace(/\.$/, '');
  if (u.protocol !== 'https:' || u.username || u.password) return undefined;
  if (ipaddr.isValid(host.replace(/^\[|\]$/g, '')) || host.split('.').length < 2 || host === 'localhost' || host.endsWith('.localhost')) return undefined;
  return host;
}

// Seal in the web palette (ink, paper, stamp); served at /agent-image.svg and inlined where no https host exists.
export const AGENT_IMAGE_SVG =
  '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 256 256"><rect width="256" height="256" rx="32" fill="#120f0c"/>' +
  '<circle cx="128" cy="128" r="94" fill="none" stroke="#e35236" stroke-width="10"/>' +
  '<circle cx="128" cy="128" r="76" fill="none" stroke="#e35236" stroke-width="3" stroke-dasharray="6 6"/>' +
  '<path d="M104 78h56v16h-38v24h32v16h-32v44h-18z" fill="#f3eee3"/></svg>';

/** EIP-8004 `image`: our https route when deployed, else a data: URI so no localhost URL is ever written on chain. */
export const agentImage = (publicUrl = env.PUBLIC_URL) =>
  publicHttpsHost(publicUrl) ? `${baseUrl(publicUrl)}/agent-image.svg` : `data:image/svg+xml;base64,${Buffer.from(AGENT_IMAGE_SVG).toString('base64')}`;

/** HCS-14 UAID: hash over stable agent data; uid carries the ERC-8004 agent id once minted. */
export function fiduciaryUaid(agentId: string | null = env.FIDUCIARY_AGENT_ID ?? null, publicUrl = env.PUBLIC_URL) {
  return createUaid(
    { registry: 'erc-8004', name: NAME, version: VERSION, protocol: 'rest', nativeId: `hedera:testnet:${AUDITOR.id}`, skills: SKILLS },
    { uid: agentId ?? '0', domain: httpsHost(publicUrl) },
  );
}

/** EIP-8004 registration-v1 file, served at /.well-known/agent-registration.json and stored on chain as the agentURI. */
export function registrationFile(agentId: string | null = env.FIDUCIARY_AGENT_ID ?? null, publicUrl = env.PUBLIC_URL) {
  const base = baseUrl(publicUrl);
  return {
    type: REGISTRATION_TYPE,
    name: NAME,
    description: DESCRIPTION,
    image: agentImage(publicUrl),
    services: [
      ...paidCatalog(base).map((r) => ({ name: r.serviceName, endpoint: resourceUrl(base, r.path), version: 'x402-v2' })),
      { name: 'UCP', endpoint: `${base}/.well-known/ucp`, version: UCP_VERSION },
      // HCS-14 `uaid:aid:` is not a DID (only `uaid:did:` wraps one), so it is not listed under EIP-8004's "DID" name.
      { name: 'UAID', endpoint: fiduciaryUaid(agentId, publicUrl), version: 'hcs-14' },
    ],
    x402Support: true,
    active: true,
    registrations: agentId === null ? [] : [{ agentId: Number(agentId), agentRegistry: AGENT_REGISTRY }],
    supportedTrust: ['reputation'],
  };
}

/** HCS-11 AI agent profile schema, ported from @hashgraphonline/standards-sdk (hcs-11/client.ts AIAgentProfileSchema). */
export const Hcs11AgentProfile = z.object({
  version: z.string().min(1),
  type: z.literal(1),
  display_name: z.string().min(1),
  alias: z.string().optional(),
  bio: z.string().optional(),
  socials: z.array(z.object({ platform: z.string().min(1), handle: z.string().min(1) })).optional(),
  profileImage: z.string().optional(),
  uaid: z.string().min(1),
  properties: z.record(z.string(), z.unknown()).optional(),
  inboundTopicId: z.string().optional(),
  outboundTopicId: z.string().optional(),
  aiAgent: z.object({
    type: z.union([z.literal(0), z.literal(1)]),
    capabilities: z.array(z.number().int().min(0).max(18)).min(1),
    model: z.string().min(1),
    creator: z.string().optional(),
  }),
});

/** HCS-11 type 1 (AI agent) profile, inscribed via HCS-1 by scripts/publish-profile.ts. URLs only on an https host. */
export function hcs11Profile(agentId: string | null = env.FIDUCIARY_AGENT_ID ?? null, publicUrl = env.PUBLIC_URL) {
  const base = baseUrl(publicUrl);
  const urls = httpsHost(publicUrl) ? { registration: `${base}/.well-known/agent-registration.json`, ucp: `${base}/.well-known/ucp` } : {};
  return {
    version: '1.0',
    type: 1,
    display_name: NAME,
    alias: 'fiduciary',
    bio: DESCRIPTION,
    ...(publicHttpsHost(publicUrl) ? { profileImage: agentImage(publicUrl) } : {}),
    uaid: fiduciaryUaid(agentId, publicUrl),
    properties: {
      erc8004: agentId === null ? null : `${AGENT_REGISTRY}#${agentId}`,
      ...urls,
      hedera: { network: 'testnet', auditor: AUDITOR.id, trustee: TRUSTEE.id },
      topics: {
        ledger: env.HCS_LEDGER_TOPIC_ID ?? null,
        opinions: env.HCS_OPINIONS_TOPIC_ID ?? null,
        dockets: env.HCS_DOCKETS_TOPIC_ID ?? null,
        auditTrail: env.HCS_AUDIT_TRAIL_TOPIC_ID ?? null,
      },
    },
    aiAgent: { type: 1, capabilities: SKILLS, model: env.GROQ_MODEL, creator: NAME },
  };
}

/** /.well-known/agent.json: HCS-14 says emitters put the UAID in `did`. Not an A2A card; we speak REST + x402 only. */
export function agentDescriptor(agentId: string | null = env.FIDUCIARY_AGENT_ID ?? null, publicUrl = env.PUBLIC_URL) {
  const base = baseUrl(publicUrl);
  return {
    did: fiduciaryUaid(agentId, publicUrl),
    name: NAME,
    description: DESCRIPTION,
    url: base,
    version: VERSION,
    protocol: 'rest',
    payments: { x402: true, network: 'hedera:testnet' },
    services: registrationFile(agentId, publicUrl).services,
    identity: fiduciaryIdentity(agentId, publicUrl),
    profile: hcs11Profile(agentId, publicUrl),
  };
}

/** Where the inscribed profile lives: HCS-1 topic, its HRL, and the AUDITOR account memo that points at it. */
export const profileRef = (topicId: string | null = env.HCS_PROFILE_TOPIC_ID ?? null) =>
  topicId === null ? null : { account: AUDITOR.id, topicId, hrl: hcs1Hrl(topicId), accountMemo: hcs11AccountMemo(topicId) };

/** Identity fields for GET /books (books owner wires it in). */
export function fiduciaryIdentity(
  agentId: string | null = env.FIDUCIARY_AGENT_ID ?? null,
  publicUrl = env.PUBLIC_URL,
  profileTopicId: string | null = env.HCS_PROFILE_TOPIC_ID ?? null,
) {
  const base = baseUrl(publicUrl);
  return {
    uaid: fiduciaryUaid(agentId, publicUrl),
    hcs11: profileRef(profileTopicId),
    erc8004: agentId === null ? null : { agentId, agentRegistry: AGENT_REGISTRY, owner: AUDITOR.evm },
    registrationUrl: `${base}/.well-known/agent-registration.json`,
    agentCardUrl: `${base}/.well-known/agent.json`,
    ucpUrl: `${base}/.well-known/ucp`,
  };
}
