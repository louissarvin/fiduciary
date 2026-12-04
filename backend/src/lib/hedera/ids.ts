const ACCOUNT = /^0\.0\.\d{1,10}$/;
const TX = /^(0\.0\.\d{1,10})@(\d{1,19})\.(\d{1,9})$/;
const MIRROR_TX = /^(0\.0\.\d{1,10})-(\d{1,19})-(\d{1,9})$/;

export const isAccountId = (s: string) => ACCOUNT.test(s);

// Hedera prints nanos zero-padded to 9 digits, so a short fraction is a nanos count: `@1.5` is 5 ns.
const mirrorForm = (account: string, secs: string, nanos: string) => `${account}-${secs}-${nanos.padStart(9, '0')}`;

/** Accepts SDK (`0.0.1@1.2`) or mirror (`0.0.1-1-2`) form; returns mirror form or null. */
export const toMirrorTxId = (id: string): string | null => {
  const m = TX.exec(id) ?? MIRROR_TX.exec(id);
  return m ? mirrorForm(m[1]!, m[2]!, m[3]!) : null;
};

const TX_IN_TEXT = /(\d+\.\d+\.\d+)(?:@(\d{1,10})\.(\d{1,9})|-(\d{1,10})-(\d{1,9}))/;

/** First SDK or mirror tx id inside free text or a HashScan URL, in mirror form. */
export const findTxId = (s: string): string | null => {
  const m = TX_IN_TEXT.exec(s);
  return m ? mirrorForm(m[1]!, (m[2] ?? m[4])!, (m[3] ?? m[5])!) : null;
};

const VALID_START = /^(\d{1,19})(?:\.(\d{1,9}))?$/;

/** Mirror form of a topic message's submit tx id: the initial transaction id in its chunk_info. */
export const fromChunkInfo = (c: { initial_transaction_id: { account_id: string; transaction_valid_start: string } } | null | undefined) => {
  const id = c?.initial_transaction_id;
  const vs = id?.account_id ? VALID_START.exec(id.transaction_valid_start ?? '') : null;
  return vs ? mirrorForm(id!.account_id, vs[1]!, vs[2] ?? '0') : null;
};

/** Payer of a mirror transaction: the account prefix of its transaction id. */
export const payerOf = (mirrorTxId: string) => mirrorTxId.slice(0, mirrorTxId.indexOf('-'));

export const hashscanTx = (mirrorTxId: string) => `https://hashscan.io/testnet/transaction/${mirrorTxId}`;
export const hashscanAccount = (id: string) => `https://hashscan.io/testnet/account/${id}`;
// HashScan has no per-message page: link the transaction that posted the message, else the topic.
export const hashscanTopicMessage = (topicId: string, postTxId?: string | null) => {
  const tx = postTxId ? toMirrorTxId(postTxId) : null;
  return tx ? hashscanTx(tx) : `https://hashscan.io/testnet/topic/${topicId}`;
};

/** Long-zero EVM address of an account id. */
export const longZero = (id: string): `0x${string}` =>
  `0x${BigInt(id.split('.')[2]!).toString(16).padStart(40, '0')}`;
