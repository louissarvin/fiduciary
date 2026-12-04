import { createHash } from 'node:crypto';
import { constants, zstdCompressSync, zstdDecompressSync } from 'node:zlib';

/** One HCS-1 message: `o` is the order index, `c` a slice of the data-URI string. */
export type Hcs1Chunk = { o: number; c: string };

// Same layout as Kiloscribe's inscriber: `{"o":N,"c":"<1000 chars>"}` stays under the 1024-byte HCS message cap.
const CHUNK_CHARS = 1000;
const MAX_FILE_BYTES = 64 * 1024;
const MEMO = /^([0-9a-f]{64}):zstd:base64$/;
const MIME = /^[a-z]+\/[a-z0-9.+-]+$/i;
const DATA_URI = /^data:([^;,]+);base64,([A-Za-z0-9+/]*={0,2})$/;

export const sha256Hex = (b: Uint8Array) => createHash('sha256').update(b).digest('hex');
export const hcs1Hrl = (topicId: string) => `hcs://1/${topicId}`;
/** HCS-11 account memo pointing at an HCS-1 profile file. */
export const hcs11AccountMemo = (topicId: string) => `hcs-11:${hcs1Hrl(topicId)}`;

/** Topic id from an `hcs-11:hcs://1/<topicId>` account memo, else null. */
export const parseHcs11AccountMemo = (memo: string) => /^hcs-11:hcs:\/\/1\/(0\.0\.\d{1,10})$/.exec(memo)?.[1] ?? null;

/** HCS-1: memo `sha256(file):zstd:base64`; chunks of `data:<mime>;base64,` + base64(zstd(file)), prefix on o=0 only. */
export function encodeHcs1(file: Uint8Array, mimeType: string) {
  if (!MIME.test(mimeType)) throw new Error(`HCS-1: bad mime type ${mimeType}`);
  if (file.length === 0 || file.length > MAX_FILE_BYTES) throw new Error(`HCS-1: file size ${file.length} out of range`);
  const body = zstdCompressSync(file, { params: { [constants.ZSTD_c_compressionLevel]: 10 } }).toString('base64');
  const data = `data:${mimeType};base64,${body}`;
  const chunks: Hcs1Chunk[] = [];
  for (let o = 0; o * CHUNK_CHARS < data.length; o++) chunks.push({ o, c: data.slice(o * CHUNK_CHARS, (o + 1) * CHUNK_CHARS) });
  return { memo: `${sha256Hex(file)}:zstd:base64`, chunks };
}

/** Reassembles an HCS-1 file and checks it against the topic memo hash. Throws on any gap, duplicate or mismatch. */
export function decodeHcs1(memo: string, messages: unknown[]) {
  const hash = MEMO.exec(memo)?.[1];
  if (!hash) throw new Error('HCS-1: memo is not <sha256>:zstd:base64');
  const chunks = messages.map((m) => {
    const { o, c } = (m ?? {}) as Partial<Hcs1Chunk>;
    if (!Number.isSafeInteger(o) || o! < 0 || typeof c !== 'string') throw new Error('HCS-1: malformed chunk');
    return { o: o!, c };
  });
  chunks.sort((a, b) => a.o - b.o);
  chunks.forEach((ch, i) => {
    if (ch.o !== i) throw new Error(`HCS-1: chunk ${i} missing or duplicated`);
  });
  const uri = DATA_URI.exec(chunks.map((ch) => ch.c).join(''));
  if (!uri) throw new Error('HCS-1: content is not a base64 data URI');
  const file = zstdDecompressSync(Buffer.from(uri[2]!, 'base64'), { maxOutputLength: MAX_FILE_BYTES });
  if (sha256Hex(file) !== hash) throw new Error('HCS-1: content hash does not match memo');
  return { mimeType: uri[1]!, file };
}
