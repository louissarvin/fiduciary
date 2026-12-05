import type { Context, Plugin } from '@hashgraph/hedera-agent-kit';
import { resolveOptions, type FiduciaryPluginOptions } from './config.ts';
import { defaultDeps, type Deps } from './tools/common.ts';
import { ENROLL_LIVING_WILL_TOOL, EnrollLivingWillTool } from './tools/enroll-living-will.ts';
import { FILE_CLAIM_TOOL, FileClaimTool } from './tools/file-claim.ts';
import { PREMORTEM_TOOL, PremortemTool } from './tools/premortem.ts';
import { REQUEST_AUDIT_TOOL, RequestAuditTool } from './tools/request-audit.ts';

export const PLUGIN_VERSION = '0.1.0';

export const fiduciaryPluginToolNames = { REQUEST_AUDIT_TOOL, ENROLL_LIVING_WILL_TOOL, FILE_CLAIM_TOOL, PREMORTEM_TOOL } as const;

/** Fiduciary plugin for Hedera Agent Kit v4. Options are validated here; the base URL may come from FIDUCIARY_URL at call time. */
export function createFiduciaryPlugin(options: FiduciaryPluginOptions = {}, deps: Deps = defaultDeps): Plugin {
  const opts = resolveOptions(options);
  return {
    name: 'fiduciary-agent-kit-plugin',
    version: PLUGIN_VERSION,
    description: 'Fiduciary on Hedera testnet: buy an agent audit or solvency premortem, enroll in a Chapter living will, file creditor claims; paid over x402 to pinned payees',
    tools: (_context: Context) => [new RequestAuditTool(opts, deps), new EnrollLivingWillTool(opts, deps), new FileClaimTool(opts, deps), new PremortemTool(opts, deps)],
  };
}

export const fiduciaryPlugin = createFiduciaryPlugin();
export default fiduciaryPlugin;

export { FIDUCIARY_TESTNET, LIST_PRICE_USD, DEFAULT_MAX_PRICE_USD, type FiduciaryPluginOptions } from './config.ts';
export { operatorSigner, acceptable, tinybarCap, type PaymentLock } from './x402.ts';
export { RequestAuditTool, EnrollLivingWillTool, FileClaimTool, PremortemTool };
export { requestAuditParams } from './tools/request-audit.ts';
export { enrollParams } from './tools/enroll-living-will.ts';
export { fileClaimParams } from './tools/file-claim.ts';
export { premortemParams } from './tools/premortem.ts';
