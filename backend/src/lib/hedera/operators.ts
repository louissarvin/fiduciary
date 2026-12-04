import { Client, PrivateKey } from '@hiero-ledger/sdk';
import { env } from '../../config/main-config.ts';

export type Operator = {
  id: string;
  key: PrivateKey;
  evm: `0x${string}`;
  client: Client;
};

// One client per operator: execute() always adds the executing client's operator signature.
const make = (id: string, rawKey: string): Operator => {
  const key = PrivateKey.fromStringECDSA(rawKey);
  const client = Client.forTestnet({ scheduleNetworkUpdate: false }).setOperator(id, key);
  return { id, key, evm: `0x${key.publicKey.toEvmAddress()}`, client };
};

export const AUDITOR = make(env.AUDITOR_ACCOUNT_ID, env.AUDITOR_PRIVATE_KEY);
export const TRUSTEE = make(env.TRUSTEE_ACCOUNT_ID, env.TRUSTEE_PRIVATE_KEY);

// Queues that still submit through these clients (audit trail) register here, so scripts do not close them mid-retry.
const beforeClose: (() => Promise<unknown>)[] = [];
export const onBeforeClose = (fn: () => Promise<unknown>) => void beforeClose.push(fn);

export const closeOperators = async () => {
  await Promise.allSettled(beforeClose.map((fn) => fn()));
  AUDITOR.client.close();
  TRUSTEE.client.close();
};
