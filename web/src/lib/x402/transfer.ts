import {
  AccountId,
  Hbar,
  TransactionId,
  TransferTransaction,
} from '@hiero-ledger/sdk'
import { PaymentRefusedError, refusal } from './offer'
import type { Lock, Offer } from './offer'
import { HEDERA } from '@/lib/chains'

// A single node keeps one body to sign. Testnet node 0.0.3 is the SDK's first testnet node.
const NODE = AccountId.fromString('0.0.3')

/**
 * The exact x402 transfer: payer -amount, payTo +amount, one asset, transaction id owned by the
 * facilitator fee payer, no memo. Frozen so the wallet signs the same bytes the facilitator submits.
 */
export function buildTransfer(payer: string, offer: Offer, lock: Lock) {
  const why = refusal(offer, lock, payer)
  if (why)
    throw new PaymentRefusedError(`Refused to build the transfer: ${why}.`)
  const amount = BigInt(offer.amount)
  const tx = new TransferTransaction()
  if (offer.asset === HEDERA.hbarAsset) {
    tx.addHbarTransfer(payer, Hbar.fromTinybars((-amount).toString()))
    tx.addHbarTransfer(offer.payTo, Hbar.fromTinybars(amount.toString()))
  } else {
    tx.addTokenTransfer(offer.asset, payer, -amount)
    tx.addTokenTransfer(offer.asset, offer.payTo, amount)
  }
  return tx
    .setTransactionId(TransactionId.generate(offer.extra!.feePayer!))
    // Hedera's maximum; the SDK default of 120 s expired while a person read the wallet prompt.
    .setTransactionValidDuration(180)
    .setNodeAccountIds([NODE])
    .freeze()
}
