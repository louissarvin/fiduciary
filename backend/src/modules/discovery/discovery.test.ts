import { afterAll, describe, expect, test } from 'bun:test';
import Fastify, { type FastifyPluginAsync } from 'fastify';
import { serializerCompiler, validatorCompiler } from 'fastify-type-provider-zod';
import { z } from 'zod';
import { validateDiscoveryExtension, validateDiscoveryExtensionSpec, type DiscoveryExtension } from '@x402/extensions/bazaar';
import { errorHandler } from '../../utils/errorHandler.ts';
import { paidCatalog, paidRoutesConfig, PRICES } from '../../lib/x402/server.ts';
import { AUDITOR, TRUSTEE } from '../../lib/hedera/operators.ts';
import { auditRoutes } from '../audit/routes.ts';
import { premortemRoutes } from '../chapter/premortem.ts';
import { chapterRoutes } from '../chapter/routes.ts';
import { discoveryRoutes } from './routes.ts';
import { AGENT_IMAGE_SVG, agentDescriptor, AGENT_REGISTRY, fiduciaryIdentity, fiduciaryUaid, publicHttpsHost, registrationFile, REGISTRATION_TYPE } from './identity.ts';
import { UCP_HANDLER_ID, ucpAuthority, ucpProfile } from './ucp.ts';
import { createUaid } from './uaid.ts';

const HTTPS = 'https://fiduciary.example';

describe('HCS-14 UAID', () => {
  // Expected values produced by @hashgraphonline/standards-sdk@0.1.192 createUaid.
  test('matches the reference SDK', () => {
    expect(
      createUaid(
        { registry: 'hol', name: 'Runway', version: '1.0.0', protocol: 'a2a', nativeId: 'hedera:testnet:0.0.1234567', skills: [17, 9, 10] },
        { uid: '0', domain: 'runway.example' },
      ),
    ).toBe('uaid:aid:496sa3MamvziUcccXz8kPAvJceTSAZvSndCk71cFK7fRFVdUK6yXEQQnrvyau3Sy89;uid=0;registry=hol;nativeId=hedera:testnet:0.0.1234567;domain=runway.example');
    expect(
      createUaid({ registry: ' ERC-8004 ', name: ' Fiduciary ', version: '1.0.0', protocol: 'REST', nativeId: 'hedera:testnet:0.0.10349659', skills: [16, 10, 15, 14] }, { uid: '7' }),
    ).toBe('uaid:aid:8aZLK8yeNP2kzJqenBANNnwpdAQyPdDsMGHByNaXGvtgZuM7uECYPDTD52zEtz6kkB;uid=7;registry=erc-8004;nativeId=hedera:testnet:0.0.10349659');
    expect(createUaid({ registry: 'hol', name: 'Support Agent', version: '1.0.0', protocol: 'hcs-10', nativeId: 'hedera:testnet:0.0.123456', skills: [0, 17] })).toBe(
      'uaid:aid:791vW8NebBtqg1oSUJz8MstX8i7guBrMAu4DTFyTwFY21MMHXbUU9YxqQbXgbEbrPj;uid=0;registry=hol;nativeId=hedera:testnet:0.0.123456',
    );
  });

  test('rejects empty fields and param injection', () => {
    const d = { registry: 'hol', name: ' ', version: '1', protocol: 'rest', nativeId: 'x', skills: [] };
    expect(() => createUaid(d)).toThrow('name is required');
    expect(() => createUaid({ ...d, name: 'a', skills: [-1] })).toThrow('skills');
    expect(() => createUaid({ ...d, name: 'a' }, { domain: 'a.example;uid=9' })).toThrow('must not contain');
  });

  test('hash is stable across agent id and host; only routing params change', () => {
    const id = (u: string) => u.split(';')[0];
    expect(id(fiduciaryUaid('245', HTTPS))).toBe(id(fiduciaryUaid(null, 'http://localhost:3700')));
    expect(fiduciaryUaid('245', HTTPS)).toEndWith(`;uid=245;registry=erc-8004;nativeId=hedera:testnet:${AUDITOR.id};domain=fiduciary.example`);
    expect(fiduciaryUaid(null, 'http://localhost:3700')).not.toContain('domain=');
  });
});

describe('EIP-8004 registration file', () => {
  test('registration-v1 shape with all paid services', () => {
    const f = registrationFile('245', `${HTTPS}/`);
    expect(f.type).toBe(REGISTRATION_TYPE);
    expect(f.x402Support).toBe(true);
    expect(f.supportedTrust).toEqual(['reputation']);
    expect(f.registrations).toEqual([{ agentId: 245, agentRegistry: AGENT_REGISTRY }]);
    expect(f.services.map((s) => s.endpoint)).toEqual([
      `${HTTPS}/audit`,
      `${HTTPS}/premortem`,
      `${HTTPS}/chapter/enroll`,
      `${HTTPS}/chapter/cases/{caseId}/claims`,
      `${HTTPS}/.well-known/ucp`,
      fiduciaryUaid('245', HTTPS),
    ]);
    expect(registrationFile(null, HTTPS).registrations).toEqual([]);
    expect(f.services.at(-1)).toEqual({ name: 'UAID', endpoint: fiduciaryUaid('245', HTTPS), version: 'hcs-14' });
    expect(f.services.map((s) => s.name)).not.toContain('DID');
  });

  test('EIP MUST fields, image on the https host, never a localhost URL', () => {
    const f = registrationFile('245', HTTPS);
    for (const k of ['type', 'name', 'description', 'image', 'services', 'x402Support', 'active', 'registrations', 'supportedTrust']) expect(f).toHaveProperty(k);
    expect(f.image).toBe(`${HTTPS}/agent-image.svg`);
    const dev = registrationFile('245', 'http://localhost:3700');
    expect(dev.image).toBe(`data:image/svg+xml;base64,${Buffer.from(AGENT_IMAGE_SVG).toString('base64')}`);
    expect(registrationFile('245', 'https://localhost:3700').image).toStartWith('data:image/svg+xml;base64,');
  });

  test('publicHttpsHost accepts only https on a registered domain', () => {
    expect(publicHttpsHost('https://Fiduciary.Example./x')).toBe('fiduciary.example');
    for (const u of ['http://fiduciary.example', 'https://localhost:3700', 'https://a.localhost', 'https://127.0.0.1', 'https://[::1]', 'https://intranet', 'https://u:p@fiduciary.example', 'nope'])
      expect(publicHttpsHost(u)).toBeUndefined();
  });

  test('books identity fields', () => {
    expect(fiduciaryIdentity('245', HTTPS)).toMatchObject({ erc8004: { agentId: '245', agentRegistry: AGENT_REGISTRY, owner: AUDITOR.evm }, ucpUrl: `${HTTPS}/.well-known/ucp` });
    expect(fiduciaryIdentity(null, HTTPS).erc8004).toBeNull();
    expect(agentDescriptor('245', HTTPS).did).toBe(fiduciaryUaid('245', HTTPS));
  });
});

describe('well-known routes', async () => {
  const app = Fastify();
  await app.register(discoveryRoutes);
  afterAll(() => app.close());

  test.each(['/.well-known/ucp', '/.well-known/agent.json', '/.well-known/agent-registration.json'])('%s is public JSON', async (url) => {
    const r = await app.inject({ url });
    expect(r.statusCode).toBe(200);
    expect(r.headers['content-type']).toStartWith('application/json');
    expect(r.headers['access-control-allow-origin']).toBe('*');
    expect(r.json().success).toBeUndefined();
  });

  test('UCP profile lists every paid route with price, payTo and network', async () => {
    const { ucp } = (await app.inject({ url: '/.well-known/ucp' })).json();
    expect(ucp.version).toBe('2026-08-25');
    for (const reg of [ucp.services, ucp.payment_handlers]) for (const v of Object.values(reg)) expect(Array.isArray(v)).toBe(true);
    // Clients select by entry id: the handler key follows the PUBLIC_URL host.
    const h = Object.values<{ id: string; config: { resources: { priceUsd: string; payTo: string; method: string }[] } }[]>(ucp.payment_handlers)
      .flat()
      .find((x) => x.id === UCP_HANDLER_ID)!;
    expect(h).toMatchObject({ id: 'x402_hedera_testnet', version: '2026-08-25', config: { network: 'hedera:testnet', scheme: 'exact' } });
    expect(h.config.resources.map((r) => [r.method, r.priceUsd, r.payTo])).toEqual([
      ['POST', PRICES.audit.usd, AUDITOR.id],
      ['POST', PRICES.premortem.usd, AUDITOR.id],
      ['POST', PRICES.enroll.usd, TRUSTEE.id],
      ['POST', PRICES.claim.usd, TRUSTEE.id],
    ]);
  });

  test('agent image is an inert public SVG', async () => {
    const r = await app.inject({ url: '/agent-image.svg' });
    expect(r.statusCode).toBe(200);
    expect(r.headers['content-type']).toStartWith('image/svg+xml');
    expect(r.headers['content-security-policy']).toContain('sandbox');
    expect(r.body).toBe(AGENT_IMAGE_SVG);
    expect(r.body).not.toContain('<script');
  });

  test('agent.json carries the UAID in did', async () => {
    const card = (await app.inject({ url: '/.well-known/agent.json' })).json();
    expect(card.did).toStartWith('uaid:aid:');
    expect(card.profile).toMatchObject({ version: '1.0', type: 1, display_name: 'Fiduciary', uaid: card.did, aiAgent: { type: 1 } });
  });
});

describe('UCP namespace authority', () => {
  // UCP v2026-08-25 common/types/reverse_domain_name.json
  const REVERSE_DOMAIN = /^[a-z](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9_-]*[a-z0-9_])?)+$/;
  const keys = (url: string) => { const { ucp } = ucpProfile(url); return [...Object.keys(ucp.services), ...Object.keys(ucp.payment_handlers)]; };

  test('handler and service names sit under the reversed PUBLIC_URL host', () => {
    expect(ucpAuthority('https://fiduciary-production.up.railway.app')).toBe('app.railway.up.fiduciary-production');
    expect(keys('https://fiduciary-production.up.railway.app')).toEqual(['app.railway.up.fiduciary-production.agents', 'app.railway.up.fiduciary-production.x402.exact']);
    for (const k of keys(HTTPS)) expect(k).toStartWith('example.fiduciary.');
  });

  test('no registered domain falls back to localhost, never a namespace someone else owns', () => {
    expect(keys('http://localhost:3700')).toEqual(['localhost.agents', 'localhost.x402.exact']);
    expect(keys('https://10.0.0.1')).toEqual(['localhost.agents', 'localhost.x402.exact']);
  });

  test('names match the UCP reverse-domain schema and declare no schema URL', () => {
    for (const url of [HTTPS, 'http://localhost:3700', 'https://fiduciary-production.up.railway.app']) {
      for (const k of keys(url)) expect(k).toMatch(REVERSE_DOMAIN);
      const { ucp } = ucpProfile(url);
      for (const entries of [...Object.values(ucp.services), ...Object.values(ucp.payment_handlers)]) for (const e of entries) expect(e).not.toHaveProperty('schema');
    }
  });
});

describe('bazaar declarations', async () => {
  const listed = paidRoutesConfig(`${HTTPS}/`);

  test('every paid route is declared on an https host, none on http', () => {
    expect(Object.keys(listed)).toEqual(['POST /audit', 'POST /premortem', 'POST /chapter/enroll', 'POST /chapter/cases/:caseId/claims']);
    for (const cfg of Object.values(listed)) expect(cfg.extensions?.bazaar).toBeDefined();
    for (const cfg of Object.values(paidRoutesConfig('http://localhost:3700'))) expect(cfg.extensions).toBeUndefined();
  });

  test('declarations pass the x402 spec and schema validators', () => {
    for (const [route, cfg] of Object.entries(listed)) {
      const ext = structuredClone(cfg.extensions!.bazaar) as DiscoveryExtension & { info: { input: { method?: string } } };
      expect(validateDiscoveryExtensionSpec(ext as unknown as Record<string, unknown>)).toMatchObject({ valid: true });
      ext.info.input.method = route.split(' ')[0];
      const v = validateDiscoveryExtension(ext);
      expect(v.errors ?? []).toEqual([]);
    }
  });

  // Real route plugins without x402: a body that passes validation reaches the handler and fails on the missing payment.
  const real = Fastify().withTypeProvider();
  real.setValidatorCompiler(validatorCompiler);
  real.setSerializerCompiler(serializerCompiler);
  real.setErrorHandler(errorHandler);
  await real.register(auditRoutes);
  await real.register(premortemRoutes);
  await real.register(chapterRoutes as FastifyPluginAsync, { prefix: '/chapter' });
  afterAll(() => real.close());
  const post = async (path: string, body: unknown) => (await real.inject({ method: 'POST', url: path, payload: body as object })).json().error?.code;

  for (const r of paidCatalog(HTTPS)) {
    const d = r.discovery;
    const path = r.path.replace(':caseId', 'pathParams' in d ? String(d.pathParams.caseId) : '');
    const schema = z.fromJSONSchema(d.inputSchema as never);

    test(`${r.route}: example body is accepted by the route and the declared schema`, async () => {
      expect(await post(path, d.input)).toBe('PAYMENT_UNREADABLE');
      expect(schema.safeParse(d.input).success).toBe(true);
    });

    test(`${r.route}: each declared required field is required by the route`, async () => {
      for (const k of d.inputSchema.required) {
        const body: Record<string, unknown> = { ...d.input };
        delete body[k];
        expect(await post(path, body)).toBe('VALIDATION_ERROR');
        expect(schema.safeParse(body).success).toBe(false);
      }
    });

    test(`${r.route}: a malformed id is rejected by both`, async () => {
      const k = d.inputSchema.required[0] as string;
      // '0x10' fails every id regex but still parses as BigInt, so it isolates schema validation.
      const body = { ...d.input, [k]: '0x10' };
      expect(await post(path, body)).toBe('VALIDATION_ERROR');
      expect(schema.safeParse(body).success).toBe(false);
    });
  }
});
