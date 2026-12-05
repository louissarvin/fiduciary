/** Asks the running Haiku Desk for one heartbeat tick (ledger HEARTBEAT, Fiduciary HEARTBEATS, PETITION if the rule trips). */
import { admin, say } from './lib.ts';

try {
  say('heartbeat', await admin('/admin/heartbeat'));
} catch (e) {
  console.error(`heartbeat failed: ${(e as Error).message}`);
  process.exit(1);
}
