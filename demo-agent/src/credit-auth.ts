import { PublicKey, type PrivateKey } from '@hiero-ledger/sdk';

/** A credit redemption is signed by the customer's Hedera key, so only the account that paid can spend its credits. */
export const MAX_SKEW_SEC = 120;

export const creditMessage = (accountId: string, ts: number, topic: string) => `haiku-desk/credit/v1|${accountId}|${ts}|${topic}`;

export function signCredit(key: PrivateKey, accountId: string, topic: string, ts = Math.floor(Date.now() / 1000)) {
  const sig = key.sign(new TextEncoder().encode(creditMessage(accountId, ts, topic)));
  return { accountId, topic, ts, signature: Buffer.from(sig).toString('hex') };
}

/** Mirror key JSON to an SDK public key; null for key lists and unknown types. */
export function mirrorKey(k: { _type: string; key: string } | null) {
  if (!k) return null;
  if (k._type === 'ECDSA_SECP256K1') return PublicKey.fromStringECDSA(k.key);
  if (k._type === 'ED25519') return PublicKey.fromStringED25519(k.key);
  return null;
}

export function verifyCredit(
  pub: PublicKey,
  req: { accountId: string; topic: string; ts: number; signature: string },
  nowSec = Math.floor(Date.now() / 1000),
) {
  if (Math.abs(nowSec - req.ts) > MAX_SKEW_SEC) return false;
  if (!/^[0-9a-fA-F]{128}$/.test(req.signature)) return false;
  try {
    return pub.verify(new TextEncoder().encode(creditMessage(req.accountId, req.ts, req.topic)), Buffer.from(req.signature, 'hex'));
  } catch {
    return false;
  }
}
