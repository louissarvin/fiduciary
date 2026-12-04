import { describe, expect, test } from 'bun:test';
import { randomBytes } from 'node:crypto';
import { AUDITOR } from '../../lib/hedera/operators.ts';
import { decodeHcs1, encodeHcs1, hcs11AccountMemo, hcs1Hrl, parseHcs11AccountMemo, sha256Hex } from './hcs1.ts';
import { fiduciaryIdentity, Hcs11AgentProfile, hcs11Profile } from './identity.ts';

const HTTPS = 'https://fiduciary.example';
const json = (v: unknown) => new TextEncoder().encode(JSON.stringify(v));
const wire = (c: unknown) => new TextEncoder().encode(JSON.stringify(c)).length;

describe('HCS-1 encoding', () => {
  test('profile round trip: memo is sha256 of the raw file, zstd, base64', () => {
    const file = json(hcs11Profile('245', HTTPS));
    const { memo, chunks } = encodeHcs1(file, 'application/json');
    expect(memo).toBe(`${sha256Hex(file)}:zstd:base64`);
    expect(chunks[0]!.c).toStartWith('data:application/json;base64,KLUv/'); // zstd magic 28 b5 2f fd
    const back = decodeHcs1(memo, chunks);
    expect(back.mimeType).toBe('application/json');
    expect(Buffer.from(back.file).equals(Buffer.from(file))).toBe(true);
  });

  test('multi-chunk: every message fits 1024 bytes, prefix only on o=0, any order reassembles', () => {
    const file = randomBytes(5000); // incompressible, forces several chunks
    const { memo, chunks } = encodeHcs1(file, 'application/octet-stream');
    expect(chunks.length).toBeGreaterThan(5);
    chunks.forEach((c, i) => {
      expect(c.o).toBe(i);
      expect(wire(c)).toBeLessThanOrEqual(1024);
      if (i > 0) expect(c.c).not.toContain('data:');
    });
    const shuffled = [...chunks].reverse();
    expect(Buffer.from(decodeHcs1(memo, shuffled).file).equals(file)).toBe(true);
  });

  test('rejects gaps, duplicates, tampering and bad memos', () => {
    const { memo, chunks } = encodeHcs1(randomBytes(3000), 'application/octet-stream');
    expect(() => decodeHcs1(memo, chunks.slice(1))).toThrow('missing or duplicated');
    expect(() => decodeHcs1(memo, [...chunks, chunks[1]])).toThrow('missing or duplicated');
    expect(() => decodeHcs1(memo, [...chunks.slice(0, -1), { o: chunks.length - 1, c: 3 }])).toThrow('malformed chunk');
    expect(() => decodeHcs1(memo, [null, ...chunks.slice(1)])).toThrow('malformed chunk');
    expect(() => decodeHcs1(memo.replace(':zstd:', ':brotli:'), chunks)).toThrow('memo');
    expect(() => decodeHcs1(memo.slice(1), chunks)).toThrow('memo');
    const other = encodeHcs1(randomBytes(3000), 'application/octet-stream');
    expect(() => decodeHcs1(memo, other.chunks)).toThrow('hash does not match');
    const noPrefix = chunks.map((c) => (c.o === 0 ? { o: 0, c: c.c.replace(/^data:[^,]+,/, '') } : c));
    expect(() => decodeHcs1(memo, noPrefix)).toThrow('data URI');
  });

  test('refuses empty, oversized or oddly typed files', () => {
    expect(() => encodeHcs1(new Uint8Array(), 'application/json')).toThrow('size');
    expect(() => encodeHcs1(new Uint8Array(65 * 1024), 'application/json')).toThrow('size');
    expect(() => encodeHcs1(json({}), 'application/json;base64,x')).toThrow('mime');
  });
});

describe('HCS-11 profile and reference', () => {
  test('profile passes the HCS-11 AI agent schema', () => {
    expect(Hcs11AgentProfile.safeParse(hcs11Profile('245', HTTPS)).success).toBe(true);
    expect(Hcs11AgentProfile.safeParse(hcs11Profile(null, 'http://localhost:3700')).success).toBe(true);
    expect(Hcs11AgentProfile.safeParse({ ...hcs11Profile('245', HTTPS), aiAgent: { type: 1, capabilities: [], model: 'm' } }).success).toBe(false);
  });

  test('on-chain profile carries URLs only for an https host', () => {
    expect(hcs11Profile('245', HTTPS).properties).toMatchObject({ registration: `${HTTPS}/.well-known/agent-registration.json`, ucp: `${HTTPS}/.well-known/ucp` });
    expect(JSON.stringify(hcs11Profile('245', 'http://localhost:3700'))).not.toContain('localhost');
    expect(hcs11Profile('245', HTTPS).profileImage).toBe(`${HTTPS}/agent-image.svg`);
    expect(hcs11Profile('245', 'http://localhost:3700')).not.toHaveProperty('profileImage');
  });

  test('account memo and HRL formats', () => {
    expect(hcs1Hrl('0.0.42')).toBe('hcs://1/0.0.42');
    expect(hcs11AccountMemo('0.0.42')).toBe('hcs-11:hcs://1/0.0.42');
    expect(parseHcs11AccountMemo('hcs-11:hcs://1/0.0.42')).toBe('0.0.42');
    for (const m of ['', 'hcs-11:hcs://2/0.0.42', 'hcs-11:ipfs://x', 'hcs-11:hcs://1/0.0.42;x']) expect(parseHcs11AccountMemo(m)).toBeNull();
  });

  test('identity exposes the profile topic, HRL and memo', () => {
    expect(fiduciaryIdentity('245', HTTPS, '0.0.42').hcs11).toEqual({
      account: AUDITOR.id,
      topicId: '0.0.42',
      hrl: 'hcs://1/0.0.42',
      accountMemo: 'hcs-11:hcs://1/0.0.42',
    });
    expect(fiduciaryIdentity('245', HTTPS, null).hcs11).toBeNull();
  });
});
