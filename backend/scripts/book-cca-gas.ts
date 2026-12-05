// Books operator-borne (TRUSTEE or AUDITOR) gas of the native Hedera CCA runs (scripts/out/cca-hedera-*.json) as COST NETWORK_FEE.
// The fee bearer and amount come from the mirror record, so each entry ties to the audit's FEE leg (same mirror tx id, exact tinybar).
// Usage: bun scripts/book-cca-gas.ts [--apply]   (dry run by default; idempotent on txId)
import { env } from '../src/config/main-config.ts';
import { prisma } from '../src/lib/prisma.ts';
import { closeOperators } from '../src/lib/hedera/operators.ts';
import { getTransaction } from '../src/lib/hedera/mirror.ts';
import { toMirrorTxId } from '../src/lib/hedera/ids.ts';
import { feeBearer } from '../src/modules/audit/books.ts';
import { bookEntry } from '../src/modules/books/ledger.ts';

const apply = process.argv.includes('--apply');
const FILES = ['cca-hedera-deploy.json', 'cca-hedera-run.json', 'min-bid-hook-hedera.json', 'cca-hedera-smoke.json', 'cca-hedera-usdc-setup.json', 'cca-hedera-usdc-auction.json', 'cca-hedera-usdc-proof.json'];

type Item = { label: string; hederaTxId: string };

/** Every object carrying a hederaTxId, labelled by its own label or its parent key. */
function collect(v: unknown, key: string, out: Item[]) {
  if (!v || typeof v !== 'object') return;
  if (Array.isArray(v)) return v.forEach((x) => collect(x, key, out));
  const o = v as Record<string, unknown>;
  if (typeof o.hederaTxId === 'string') out.push({ label: typeof o.label === 'string' ? o.label : `deploy ${key}`, hederaTxId: o.hederaTxId });
  for (const [k, x] of Object.entries(o)) collect(x, k, out);
}

const items: Item[] = [];
for (const f of FILES) collect(await Bun.file(new URL(`./out/${f}`, import.meta.url)).json(), f, items);

const rows: Record<string, unknown>[] = [];
let tinybar = 0n;
try {
  for (const it of items) {
    const id = toMirrorTxId(it.hederaTxId);
    if (!id) throw new Error(`bad tx id ${it.hederaTxId}`);
    const t = (await getTransaction(id)).find((x) => x.nonce === 0);
    if (!t) throw new Error(`${id} not on the mirror`);
    const bearer = feeBearer(t);
    const ours = bearer === env.TRUSTEE_ACCOUNT_ID || bearer === env.AUDITOR_ACCOUNT_ID;
    const existing = await prisma.ledgerEntry.findUnique({ where: { txId: id }, select: { id: true } });
    const action = !ours ? 'skip: not borne by an operator' : existing ? 'skip: already booked' : apply ? 'booked' : 'would book';
    if (ours && !existing && apply) {
      await bookEntry({ type: 'COST', category: 'NETWORK_FEE', amountAtomic: String(t.charged_tx_fee), asset: 'HBAR', counterparty: '0.0.802', txId: id, note: `CCA on Hedera: ${it.label}` });
    }
    if (ours) tinybar += BigInt(t.charged_tx_fee);
    rows.push({ label: it.label, txId: id, name: t.name, result: t.result, bearer, tinybar: t.charged_tx_fee, action });
  }
  console.log(JSON.stringify({ apply, items: rows.length, operatorTinybar: tinybar.toString(), rows }, null, 1));
} finally {
  await prisma.$disconnect();
  closeOperators();
}
