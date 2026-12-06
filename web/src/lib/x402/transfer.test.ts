import { describe, expect, it } from 'vitest'
import { PrivateKey, Transaction } from '@hiero-ledger/sdk'
import { PaymentRefusedError } from './offer'
import { buildTransfer } from './transfer'
import type { Lock, Offer } from './offer'
import type { TransferTransaction } from '@hiero-ledger/sdk'

const lock: Lock = {
  payTo: '0.0.10349659',
  maxUsdcAtomic: 50_000n,
  maxTinybar: 120_000_000n,
}
const offer = (o: Partial<Offer> = {}): Offer => ({
  scheme: 'exact',
  network: 'hedera:testnet',
  amount: '50000',
  asset: '0.0.429274',
  payTo: lock.payTo,
  extra: { feePayer: '0.0.7162784' },
  ...o,
})

describe('buildTransfer', () => {
  it('builds a frozen two-leg USDC transfer owned by the fee payer', () => {
    const tx = buildTransfer('0.0.1111', offer(), lock)
    const back = Transaction.fromBytes(tx.toBytes()) as TransferTransaction
    expect(back.transactionId?.accountId?.toString()).toBe('0.0.7162784')
    const legs = back.tokenTransfers.get('0.0.429274')!
    expect(legs.get('0.0.1111')!.toString()).toBe('-50000')
    expect(legs.get(lock.payTo)!.toString()).toBe('50000')
    expect(back.nodeAccountIds).toHaveLength(1)
    expect(back.transactionMemo).toBe('')
  })

  it('builds an HBAR transfer', () => {
    const tx = buildTransfer(
      '0.0.1111',
      offer({ asset: '0.0.0', amount: '100000000' }),
      lock,
    )
    const back = Transaction.fromBytes(tx.toBytes()) as TransferTransaction
    const h = Object.fromEntries(
      [...back.hbarTransfers].map(([k, v]) => [
        k.toString(),
        v.toTinybars().toString(),
      ]),
    )
    expect(h).toEqual({ '0.0.1111': '-100000000', [lock.payTo]: '100000000' })
  })

  it('carries a wallet-style payer signature without changing the body', async () => {
    const tx = buildTransfer('0.0.1111', offer(), lock)
    const key = PrivateKey.generateECDSA()
    const signed = await tx.sign(key)
    const back = Transaction.fromBytes(signed.toBytes())
    expect(back.getSignatures().size).toBeGreaterThan(0)
    expect(back.transactionId?.toString()).toBe(tx.transactionId?.toString())
  })

  it('refuses unsafe offers before building anything', () => {
    expect(() =>
      buildTransfer('0.0.1111', offer({ payTo: '0.0.9' }), lock),
    ).toThrow(PaymentRefusedError)
    expect(() => buildTransfer('0.0.7162784', offer(), lock)).toThrow(
      PaymentRefusedError,
    )
  })
})
