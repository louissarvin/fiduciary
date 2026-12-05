// One-off: creates Fiduciary's HCS topics and prints the .env lines. Idempotent per variable.
import { env } from '../src/config/main-config.ts';
import { AUDITOR, TRUSTEE, closeOperators } from '../src/lib/hedera/operators.ts';
import { createTopic } from '../src/lib/hedera/hcs.ts';

const plan = [
  ['HCS_LEDGER_TOPIC_ID', AUDITOR, 'fiduciary.ledger/1', false],
  ['HCS_OPINIONS_TOPIC_ID', AUDITOR, 'fiduciary.opinions/1', false],
  ['HCS_DOCKETS_TOPIC_ID', TRUSTEE, 'fiduciary.dockets/1', false],
  ['HCS_HEARTBEATS_TOPIC_ID', TRUSTEE, 'fiduciary.heartbeats/1', true],
  ['HCS_CONSENT_TOPIC_ID', TRUSTEE, 'fiduciary.consent/1', true],
  // Spec 01: Agent Kit HcsAuditTrailHook text, AUDITOR holds the submit key.
  ['HCS_AUDIT_TRAIL_TOPIC_ID', AUDITOR, 'fiduciary.audit-trail/1', false],
] as const;

for (const [name, op, memo, open] of plan) {
  if (env[name]) {
    console.log(`${name}=${env[name]}`);
    continue;
  }
  console.log(`${name}=${await createTopic(op, memo, open)}`);
}
closeOperators();
