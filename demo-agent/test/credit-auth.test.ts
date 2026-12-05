import { expect, test } from 'bun:test';
import { PrivateKey } from '@hiero-ledger/sdk';
import { mirrorKey, signCredit, verifyCredit } from '../src/credit-auth.ts';

test('customer signature verifies against the mirror-format key and binds account, time and topic', () => {
  const key = PrivateKey.generateECDSA();
  const pub = mirrorKey({ _type: 'ECDSA_SECP256K1', key: key.publicKey.toStringRaw() })!;
  const req = signCredit(key, '0.0.7101', 'winter rain');
  expect(verifyCredit(pub, req)).toBe(true);
  expect(verifyCredit(pub, { ...req, topic: 'summer' })).toBe(false);
  expect(verifyCredit(pub, { ...req, accountId: '0.0.7102' })).toBe(false);
  expect(verifyCredit(pub, req, req.ts + 121)).toBe(false);
  expect(verifyCredit(mirrorKey({ _type: 'ECDSA_SECP256K1', key: PrivateKey.generateECDSA().publicKey.toStringRaw() })!, req)).toBe(false);
  expect(mirrorKey({ _type: 'ProtobufEncoded', key: '00' })).toBeNull();
});
