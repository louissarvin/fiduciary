import { describe, expect, test } from 'bun:test';
import { classifyConsent } from './consents.ts';
import { enrollConsentBody } from './enroll.ts';

describe('classifyConsent', () => {
  test.each([
    ['petition, tagged', { t: 'CONSENT', agent: '0.0.5', petition: 3 }, 'PETITION'],
    ['petition, decided', { agent: '0.0.5', decision: 'PETITION', approve: true }, 'PETITION'],
    ['close', { caseId: 'cmx1', decision: 'CLOSE', approve: true }, 'CLOSE'],
    ['close with hash', { caseId: 'cmx1', decision: 'CLOSE', approve: true, waterfallHash: 'ab' }, 'CLOSE'],
    ['enroll', enrollConsentBody('0.0.5', '209'), 'ENROLL'],
    ['enroll with numeric agentId', { t: 'CONSENT', decision: 'ENROLL', agent: '0.0.5', agentId: 209, approve: true }, 'ENROLL'],
  ] as const)('%s', (_n, body, kind) => {
    expect(classifyConsent(body as Record<string, unknown>)?.kind).toBe(kind);
  });

  test.each([
    ['junk', { hello: 1 }],
    ['refusal', { t: 'CONSENT', agent: '0.0.5', approve: false }],
    ['enroll without approve', { t: 'CONSENT', decision: 'ENROLL', agent: '0.0.5', agentId: '209' }],
    ['enroll with bad agent', { t: 'CONSENT', decision: 'ENROLL', agent: 'me', agentId: '209', approve: true }],
    ['enroll with bad agentId', { t: 'CONSENT', decision: 'ENROLL', agent: '0.0.5', agentId: '-1', approve: true }],
    ['close with odd case id', { caseId: 'a b', decision: 'CLOSE', approve: true }],
    ['unknown decision', { agent: '0.0.5', decision: 'LIQUIDATE', approve: true }],
    ['null', null],
  ] as const)('ignores %s', (_n, body) => {
    expect(classifyConsent(body as Record<string, unknown> | null)).toBeNull();
  });
});
