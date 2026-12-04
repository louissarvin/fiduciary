import { ERC8004_IDENTITY, HEDERA_CHAIN_ID } from '../../config/main-config.ts';

// ERC-8004 IdentityRegistry clears agentWallet in _update on every transfer; only the new owner can set it
// again, with an EIP-712 AgentWalletSet signature from the wallet and a deadline at most 5 minutes ahead.

export const SET_AGENT_WALLET = 'setAgentWallet(uint256,address,uint256,bytes)';
export const AGENT_WALLET_SET_TYPE = 'AgentWalletSet(uint256 agentId,address newWallet,address owner,uint256 deadline)';
export const MAX_DEADLINE_SEC = 300;

/** Compact form for the CLOSE docket: who must call what, with which args. */
export function successorCall(agentId: string, successor: string) {
  return {
    mustCall: SET_AGENT_WALLET,
    contract: ERC8004_IDENTITY,
    from: successor,
    args: [agentId, successor, `deadline<=now+${MAX_DEADLINE_SEC}s`, 'sig:AgentWalletSet by newWallet'],
  };
}

/** Full note for the close result: the call plus the EIP-712 payload the successor's wallet signs. */
export function successorNote(agentId: string, successor: string) {
  return {
    ...successorCall(agentId, successor),
    reason: 'the identity transfer cleared agentWallet; payments to the agent resolve to nobody until the successor sets it',
    eip712: {
      domain: { name: 'ERC8004IdentityRegistry', version: '1', chainId: HEDERA_CHAIN_ID, verifyingContract: ERC8004_IDENTITY },
      primaryType: 'AgentWalletSet',
      type: AGENT_WALLET_SET_TYPE,
      message: { agentId, newWallet: successor, owner: successor, deadline: `unix seconds, at most block time + ${MAX_DEADLINE_SEC}` },
    },
  };
}
export type SuccessorNote = ReturnType<typeof successorNote>;
