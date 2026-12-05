// Registers Fiduciary's ERC-8004 agent (owner AUDITOR) on Hedera testnet, or refreshes its agentURI. Idempotent.
// Usage: bun scripts/register-identity.ts   (then add the printed FIDUCIARY_AGENT_ID to .env)
import { pad, parseAbi, parseEventLogs, toEventSelector, type Hex } from 'viem';
import { env, ERC8004_IDENTITY } from '../src/config/main-config.ts';
import { auditorHedera, hederaPublic } from '../src/lib/evm/clients.ts';
import { mirror } from '../src/lib/hedera/mirror.ts';
import { AUDITOR, closeOperators } from '../src/lib/hedera/operators.ts';
import { publicHttpsHost, registrationFile } from '../src/modules/discovery/identity.ts';

const abi = parseAbi([
  'function register() returns (uint256 agentId)',
  'function setAgentURI(uint256 agentId, string newURI)',
  'function tokenURI(uint256 tokenId) view returns (string)',
  'function ownerOf(uint256 tokenId) view returns (address)',
  'function balanceOf(address owner) view returns (uint256)',
  'event Registered(uint256 indexed agentId, string agentURI, address indexed owner)',
]);
const REGISTERED = toEventSelector('Registered(uint256,string,address)');
const WEEK = 7 * 86_400;
const owner = AUDITOR.evm;

// Fully on-chain file (EIP-8004 allows base64 data: URIs): survives PUBLIC_URL changes until the next refresh.
const dataUri = (agentId: string) => `data:application/json;base64,${Buffer.from(JSON.stringify(registrationFile(agentId))).toString('base64')}`;

const base = { account: auditorHedera.account, address: ERC8004_IDENTITY, abi } as const;

async function confirm(hash: Hex, what: string) {
  const rc = await hederaPublic.waitForTransactionReceipt({ hash, timeout: 90_000 });
  if (rc.status !== 'success') throw new Error(`${what} reverted: ${hash}`);
  return rc;
}

/** Agent ids AUDITOR registered, from mirror logs (topic searches are capped at 7-day windows). */
async function registeredByOwner(weeks = 12) {
  const now = Math.floor(Date.now() / 1000);
  const ids: string[] = [];
  for (let w = 0; w < weeks; w++) {
    const q = `topic0=${REGISTERED}&topic2=${pad(owner)}&timestamp=gt:${now - (w + 1) * WEEK}&timestamp=lte:${now - w * WEEK}&limit=100`;
    const r = await mirror<{ logs: { topics: Hex[] }[] }>(`/api/v1/contracts/${ERC8004_IDENTITY}/results/logs?${q}`);
    for (const l of r?.logs ?? []) ids.push(BigInt(l.topics[1]!).toString());
  }
  return ids;
}

async function refresh(agentId: string) {
  const current = await hederaPublic.readContract({ address: ERC8004_IDENTITY, abi, functionName: 'tokenURI', args: [BigInt(agentId)] });
  const want = dataUri(agentId);
  if (current === want) return { agentId, action: 'unchanged' };
  const { request } = await hederaPublic.simulateContract({ ...base, functionName: 'setAgentURI', args: [BigInt(agentId), want] });
  const rc = await confirm(await auditorHedera.writeContract(request), 'setAgentURI');
  return { agentId, action: 'setAgentURI', tx: rc.transactionHash, gasUsed: rc.gasUsed.toString() };
}

try {
  // The agentURI is public and outlives this host: never write localhost endpoints on chain (agent 245 was).
  if (!publicHttpsHost(env.PUBLIC_URL)) throw new Error(`PUBLIC_URL ${env.PUBLIC_URL} is not a public https host; set it to the deployed URL first`);
  let out: Record<string, unknown>;
  if (env.FIDUCIARY_AGENT_ID !== undefined) {
    const id = env.FIDUCIARY_AGENT_ID;
    const o = await hederaPublic.readContract({ address: ERC8004_IDENTITY, abi, functionName: 'ownerOf', args: [BigInt(id)] });
    if (o.toLowerCase() !== owner.toLowerCase()) throw new Error(`agent ${id} is owned by ${o}, not AUDITOR ${owner}`);
    out = await refresh(id);
  } else {
    const held = await hederaPublic.readContract({ address: ERC8004_IDENTITY, abi, functionName: 'balanceOf', args: [owner] });
    if (held > 0n) {
      // Never mint a second identity: an earlier run (or a crash after register) already made one.
      const ids = await registeredByOwner();
      throw new Error(`AUDITOR already holds ${held} agent(s) (registered: ${ids.join(', ') || 'none found in 12 weeks'}); set FIDUCIARY_AGENT_ID and re-run`);
    }
    // Mint first, then write the file once with its own agentId in `registrations`.
    const { request } = await hederaPublic.simulateContract({ ...base, functionName: 'register' });
    const rc = await confirm(await auditorHedera.writeContract(request), 'register');
    const [ev] = parseEventLogs({ abi, logs: rc.logs, eventName: 'Registered' });
    if (!ev) throw new Error(`no Registered event in ${rc.transactionHash}`);
    const agentId = ev.args.agentId.toString();
    out = { registerTx: rc.transactionHash, ...(await refresh(agentId)) };
  }
  console.log(JSON.stringify({ owner, agentRegistry: `eip155:296:${ERC8004_IDENTITY}`, ...out }, null, 1));
  console.log(`FIDUCIARY_AGENT_ID=${out.agentId}`);
} catch (e) {
  console.error(`register-identity failed: ${(e as Error).message.split('\n')[0]}`);
  process.exitCode = 1;
} finally {
  closeOperators();
}
