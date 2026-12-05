import { expect, test } from 'bun:test';
import { closeConsent, docketWaterfallHash, enrollConsent, latestConsentRequest, latestPetitionSeq, petitionConsent } from '../src/consent.ts';

const AGENT = '0.0.10349677';
const msg = (payer: string, body: unknown, n: number) => ({
  consensus_timestamp: `1796320000.00000000${n}`,
  message: Buffer.from(typeof body === 'string' ? body : JSON.stringify(body)).toString('base64'),
  payer_account_id: payer,
  sequence_number: n,
});

test('consent bodies match the agreed shapes', () => {
  expect(JSON.stringify(petitionConsent(AGENT, 17))).toBe('{"t":"CONSENT","agent":"0.0.10349677","decision":"PETITION","approve":true,"petition":17}');
  expect(JSON.stringify(closeConsent('case-1'))).toBe('{"caseId":"case-1","decision":"CLOSE","approve":true}');
});

test('latest PETITION uses the HCS sequence number and ignores foreign payers and junk', () => {
  const msgs = [
    msg(AGENT, { v: 1, seq: 1, type: 'OPEN' }, 1),
    msg(AGENT, { v: 1, seq: 9, type: 'PETITION' }, 2),
    msg('0.0.666', { v: 1, seq: 99, type: 'PETITION' }, 3),
    msg(AGENT, 'not json', 4),
    msg(AGENT, { v: 1, seq: 12, type: 'PETITION' }, 5),
    msg(AGENT, { v: 1, seq: 13, type: 'HEARTBEAT' }, 6),
  ];
  expect(latestPetitionSeq(msgs, AGENT)).toBe(5);
  expect(latestPetitionSeq(msgs.slice(0, 1), AGENT)).toBeNull();
});

test('enroll consent and hash-bound close consent shapes', () => {
  expect(JSON.stringify(enrollConsent(AGENT, '209'))).toBe('{"t":"CONSENT","decision":"ENROLL","agent":"0.0.10349677","agentId":"209","approve":true}');
  expect(closeConsent('case-1', 'abc')).toEqual({ caseId: 'case-1', decision: 'CLOSE', approve: true, waterfallHash: 'abc' });
  expect(closeConsent('case-1', null)).toEqual({ caseId: 'case-1', decision: 'CLOSE', approve: true });
});

test('latest CONSENT_REQUEST wins; requests without a hash read as null', () => {
  const data = {
    docketTopicId: '0.0.11716547',
    events: [
      { type: 'CONSENT_REQUEST', hcsSeq: 4, payload: { waterfallHash: 'old' } },
      { type: 'NOTE', hcsSeq: 5, payload: {} },
      { type: 'CONSENT_REQUEST', hcsSeq: 6, payload: { waterfallHash: 'new' } },
    ],
  };
  expect(latestConsentRequest(data)).toEqual({ docketTopicId: '0.0.11716547', hcsSeq: 6, waterfallHash: 'new' });
  expect(latestConsentRequest({ events: [{ type: 'CONSENT_REQUEST', hcsSeq: null, payload: {} }] })).toEqual({ docketTopicId: null, hcsSeq: null, waterfallHash: null });
  expect(latestConsentRequest({ events: [] })).toBeNull();
});

test('docket hash is only trusted from TRUSTEE for the same case', () => {
  const TRUSTEE = '0.0.10349667';
  const body = { v: 1, caseId: 'case-1', type: 'CONSENT_REQUEST', waterfallHash: 'h1' };
  expect(docketWaterfallHash(msg(TRUSTEE, body, 1), 'case-1', TRUSTEE)).toBe('h1');
  expect(docketWaterfallHash(msg('0.0.666', body, 1), 'case-1', TRUSTEE)).toBeNull();
  expect(docketWaterfallHash(msg(TRUSTEE, body, 1), 'case-2', TRUSTEE)).toBeNull();
  expect(docketWaterfallHash(msg(TRUSTEE, { ...body, type: 'NOTE' }, 1), 'case-1', TRUSTEE)).toBeNull();
  expect(docketWaterfallHash(msg(TRUSTEE, 'junk', 1), 'case-1', TRUSTEE)).toBeNull();
});
