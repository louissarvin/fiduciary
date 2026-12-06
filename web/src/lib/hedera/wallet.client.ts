// Browser-only. Load with dynamic import() so SSR never evaluates it.
// npm `buffer` polyfill, not node:buffer (externalized in browsers)
// eslint-disable-next-line node/prefer-node-protocol
import { Buffer } from 'buffer'
import {
  AccountAllowanceApproveTransaction,
  AccountId,
  ContractExecuteTransaction,
  ContractId,
  Hbar,
  LedgerId,
  TokenId,
  TopicId,
  TopicMessageSubmitTransaction
  
} from '@hiero-ledger/sdk'
import {
  DAppConnector,
  HederaChainId,
  HederaJsonRpcMethod,
  HederaSessionEvent,
} from '@hashgraph/hedera-wallet-connect'
import type {Transaction} from '@hiero-ledger/sdk';

if (!(globalThis as { Buffer?: unknown }).Buffer)
  (globalThis as { Buffer?: unknown }).Buffer = Buffer

// DAppSigner only sets the tx id, so freezeWithSigner needs explicit testnet nodes.
const NODES = ['0.0.3', '0.0.4', '0.0.5'].map((n) => AccountId.fromString(n))

let connector: DAppConnector | null = null

async function getConnector(projectId: string) {
  if (connector) return connector
  const dc = new DAppConnector(
    {
      name: 'Fiduciary',
      description: 'Independent audits and fair wind-downs for AI agents',
      url: window.location.origin,
      icons: [`${window.location.origin}/favicon.ico`],
    },
    LedgerId.TESTNET,
    projectId,
    Object.values(HederaJsonRpcMethod),
    [HederaSessionEvent.ChainChanged, HederaSessionEvent.AccountsChanged],
    [HederaChainId.Testnet],
  )
  await dc.init({ logger: 'error' })
  connector = dc
  return dc
}

const firstSigner = (dc: DAppConnector) => {
  const signer = dc.signers.at(0)
  if (!signer) throw new Error('No wallet is connected.')
  return signer
}

/** Restores a previous session without prompting. Returns the account id or null. */
export async function restore(projectId: string): Promise<string | null> {
  const dc = await getConnector(projectId)
  return dc.signers[0]?.getAccountId().toString() ?? null
}

export async function connect(projectId: string): Promise<string> {
  const dc = await getConnector(projectId)
  if (dc.signers.length === 0) {
    const ext = dc.extensions.find((e) => e.available)
    if (ext) await dc.connectExtension(ext.id)
    else await dc.openModal()
  }
  return firstSigner(dc).getAccountId().toString()
}

export async function disconnect(projectId: string) {
  const dc = await getConnector(projectId)
  await dc.disconnectAll()
}

type Result = { txId: string; status: string }

/** Wallet signs and submits; this code never sees a key. */
async function execute(projectId: string, tx: Transaction): Promise<Result> {
  const signer = firstSigner(await getConnector(projectId))
  const frozen = await tx.setNodeAccountIds(NODES).freezeWithSigner(signer)
  const res = await frozen.executeWithSigner(signer)
  const receipt = await res.getReceiptWithSigner(signer)
  return {
    txId: res.transactionId.toString(),
    status: receipt.status.toString(),
  }
}

export const submitTopicMessage = (
  projectId: string,
  topicId: string,
  message: string,
) =>
  execute(
    projectId,
    new TopicMessageSubmitTransaction()
      .setTopicId(TopicId.fromString(topicId))
      .setMessage(message),
  )

export const approveAllowance = (
  projectId: string,
  p: {
    owner: string
    spender: string
    hbarTinybar?: bigint
    token?: { id: string; atomic: bigint }
  },
) => {
  const tx = new AccountAllowanceApproveTransaction()
  if (p.hbarTinybar !== undefined)
    tx.approveHbarAllowance(
      p.owner,
      p.spender,
      Hbar.fromTinybars(p.hbarTinybar.toString()),
    )
  if (p.token)
    tx.approveTokenAllowance(
      TokenId.fromString(p.token.id),
      p.owner,
      p.spender,
      p.token.atomic,
    )
  return execute(projectId, tx)
}

/** Native ContractExecute with ABI-encoded calldata, so the wallet shows a Hedera transaction. */
export const callContract = (
  projectId: string,
  contractId: string,
  calldata: Uint8Array,
  gas: number,
) =>
  execute(
    projectId,
    new ContractExecuteTransaction()
      .setContractId(ContractId.fromString(contractId))
      .setGas(gas)
      .setFunctionParameters(calldata),
  )

/**
 * Sign only (hedera_signTransaction), never execute: the x402 facilitator submits.
 * Returns the signed transaction bytes as base64.
 */
export async function signOnly<T extends Transaction>(
  projectId: string,
  tx: T,
): Promise<string> {
  const signer = firstSigner(await getConnector(projectId))
  const signed = await signer.signTransaction(tx)
  return btoa(String.fromCharCode(...signed.toBytes()))
}
