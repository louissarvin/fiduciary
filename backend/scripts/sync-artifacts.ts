// Copies the SuccessorShares ABI and bytecode from the Foundry build so the backend image needs no Foundry.
// Run `forge build` in contracts/ first.
import { mkdir } from 'node:fs/promises';
import { dirname, join } from 'node:path';

const root = join(import.meta.dir, '..', '..');
const src = join(root, 'contracts', 'out', 'SuccessorShares.sol', 'SuccessorShares.json');
const dst = join(import.meta.dir, '..', 'src', 'modules', 'settlement', 'artifacts', 'SuccessorShares.json');

const art = (await Bun.file(src).json()) as { abi: unknown[]; bytecode: { object: string } };
if (!Array.isArray(art.abi) || !/^0x[0-9a-f]+$/i.test(art.bytecode?.object ?? '')) {
  throw new Error(`unexpected artifact shape in ${src}`);
}
await mkdir(dirname(dst), { recursive: true });
await Bun.write(dst, `${JSON.stringify({ contractName: 'SuccessorShares', abi: art.abi, bytecode: art.bytecode.object }, null, 2)}\n`);
console.log(`wrote ${dst} (${(art.bytecode.object.length - 2) / 2} bytes of creation code)`);
