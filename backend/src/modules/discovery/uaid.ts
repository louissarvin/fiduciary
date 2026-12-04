import { createHash } from 'node:crypto';

/** HCS-14 canonical agent data: the only fields hashed into a `uaid:aid`. */
export type CanonicalAgentData = { registry: string; name: string; version: string; protocol: string; nativeId: string; skills: number[] };
export type UaidParams = { uid?: string; registry?: string; proto?: string; nativeId?: string; domain?: string };

const ALPHABET = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';

/** Bitcoin-alphabet Base58, leading zero bytes as '1'. */
export function base58(bytes: Uint8Array) {
  let zeros = 0;
  while (zeros < bytes.length && bytes[zeros] === 0) zeros++;
  let n = 0n;
  for (const b of bytes) n = (n << 8n) | BigInt(b);
  let out = '';
  while (n > 0n) {
    out = ALPHABET[Number(n % 58n)] + out;
    n /= 58n;
  }
  return '1'.repeat(zeros) + out;
}

export function canonicalJson(d: CanonicalAgentData) {
  for (const [k, v] of Object.entries(d)) if (k !== 'skills' && !String(v).trim()) throw new Error(`HCS-14: ${k} is required`);
  if (!d.skills.every((s) => Number.isInteger(s) && s >= 0)) throw new Error('HCS-14: skills must be non-negative integers');
  // Key order matches the reference SDK (@hashgraphonline/standards-sdk 0.1.192), which puts skills first; the
  // spec prose says alphabetical. Following the SDK keeps our id equal to what HOL tooling recomputes.
  return JSON.stringify({
    skills: [...d.skills].sort((a, b) => a - b),
    name: d.name.trim(),
    nativeId: d.nativeId.trim(),
    protocol: d.protocol.trim().toLowerCase(),
    registry: d.registry.trim().toLowerCase(),
    version: d.version.trim(),
  });
}

/** `uaid:aid:<base58(sha384(canonical))>;uid=..;registry=..;proto=..;nativeId=..;domain=..` in spec order. */
export function createUaid(d: CanonicalAgentData, p: UaidParams = {}) {
  const id = base58(createHash('sha384').update(canonicalJson(d), 'utf8').digest());
  const params: [string, string | undefined][] = [
    ['uid', p.uid ?? '0'],
    ['registry', p.registry ?? d.registry.trim().toLowerCase()],
    ['proto', p.proto],
    ['nativeId', p.nativeId ?? d.nativeId.trim()],
    ['domain', p.domain],
  ];
  for (const [k, v] of params) if (v && /[;=]/.test(v)) throw new Error(`HCS-14: ${k} must not contain ; or =`);
  return `uaid:aid:${id};${params.filter(([, v]) => v).map(([k, v]) => `${k}=${v}`).join(';')}`;
}
