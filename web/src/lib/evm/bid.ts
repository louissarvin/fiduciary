import { z } from 'zod'
import { Contract, Interface  } from 'ethers'
import {
  AUCTION_ABI,
  
  ERC20_ABI,
  PERMIT2_ABI,
  prevTickHint,
  providerFor
} from './cca'
import {  planBid, revertText } from './ccaMath'
import type {ChainAuction} from './cca';
import type {BidStep} from './ccaMath';
import type {Signer} from 'ethers';
import { CCA } from '@/lib/chains'

export type PlannedTx = {
  step: BidStep
  title: string
  /** Exactly what the wallet will be asked to sign. */
  lines: ReadonlyArray<readonly [string, string]>
  send: (signer: Signer) => Promise<{ hash: string }>
}

const iface = new Interface(AUCTION_ABI)

const RevertLike = z.object({
  code: z.union([z.string(), z.number()]).optional(),
  data: z.string().optional(),
  shortMessage: z.string().optional(),
  revert: z
    .object({ name: z.string().optional(), args: z.array(z.unknown()).optional() })
    .nullish(),
})

/** Plain-language reason for a failed simulation or send. */
export function explainRevert(e: unknown): string {
  const parsed = RevertLike.safeParse(e)
  if (!parsed.success) return 'The transaction could not be completed.'
  const err = parsed.data
  if (err.code === 'ACTION_REJECTED' || err.code === 4001)
    return 'The request was declined in your wallet.'
  let name = err.revert?.name
  const inner = err.revert?.args?.[0]
  if (name === 'ValidationHookCallFailed' && typeof inner === 'string') {
    name = iface.parseError(inner)?.name ?? name
  } else if (!name && err.data) {
    name = iface.parseError(err.data)?.name
  }
  return (
    revertText(name) ??
    (name
      ? `The contract rejected the bid (${name}).`
      : (err.shortMessage ?? 'The transaction could not be completed.'))
  )
}

/** Simulates against the current state, sends, and waits for one confirmation. */
async function simulateAndSend(
  c: Contract,
  fn: string,
  args: Array<unknown>,
): Promise<{ hash: string }> {
  await c.getFunction(fn).staticCall(...args)
  const tx = await c.getFunction(fn)(...args)
  const receipt = await tx.wait(1)
  if (!receipt || receipt.status !== 1)
    throw new Error('The transaction reverted.')
  return { hash: tx.hash as string }
}

/**
 * The transactions a Sepolia bid still needs, with exact amounts (never unlimited approvals).
 * owner is the connected EOA: the hook requires an EOA bid owner.
 */
export async function buildBidPlan(p: {
  chainId: number
  auction: string
  owner: string
  chain: ChainAuction
  amount: bigint
  maxPriceQ96: bigint
}): Promise<Array<PlannedTx>> {
  const provider = providerFor(p.chainId)
  if (!provider) throw new Error('Unsupported chain.')
  const token = new Contract(p.chain.currency.address, ERC20_ABI, provider)
  const permit2 = new Contract(CCA.permit2, PERMIT2_ABI, provider)
  const [tokenAllowance, p2, block] = await Promise.all([
    token.getFunction('allowance')(p.owner, CCA.permit2) as Promise<bigint>,
    permit2.getFunction('allowance')(
      p.owner,
      p.chain.currency.address,
      p.auction,
    ) as Promise<{ amount: bigint; expiration: bigint }>,
    provider.getBlock('latest'),
  ])
  const nowSec = BigInt(block?.timestamp ?? Math.floor(Date.now() / 1000))
  const steps = planBid({
    amount: p.amount,
    tokenAllowanceToPermit2: tokenAllowance,
    permit2Amount: p2.amount,
    permit2Expiration: p2.expiration,
    nowSec,
  })
  const sym = p.chain.currency.symbol
  const expiration = nowSec + 3600n
  const out: Array<PlannedTx> = []
  for (const step of steps) {
    if (step === 'APPROVE_TOKEN')
      out.push({
        step,
        title: `Approve ${sym} to Permit2`,
        lines: [
          ['To', p.chain.currency.address],
          ['Call', 'approve(spender, amount)'],
          ['Spender (Permit2)', CCA.permit2],
          ['Amount (atomic)', p.amount.toString()],
        ],
        send: (s) =>
          simulateAndSend(
            new Contract(p.chain.currency.address, ERC20_ABI, s),
            'approve',
            [CCA.permit2, p.amount],
          ),
      })
    else if (step === 'APPROVE_PERMIT2')
      out.push({
        step,
        title: 'Let Permit2 pay the auction for this bid',
        lines: [
          ['To', CCA.permit2],
          ['Call', 'approve(token, spender, amount, expiration)'],
          ['Spender (auction)', p.auction],
          ['Amount (atomic)', p.amount.toString()],
          ['Expires (unix)', expiration.toString()],
        ],
        send: (s) =>
          simulateAndSend(
            new Contract(CCA.permit2, PERMIT2_ABI, s),
            'approve',
            [p.chain.currency.address, p.auction, p.amount, expiration],
          ),
      })
    else
      out.push({
        step,
        title: 'Submit the bid',
        lines: [
          ['To (auction)', p.auction],
          ['Call', 'submitBid(maxPrice, amount, owner, prevTick, hookData)'],
          ['Max price (Q96)', p.maxPriceQ96.toString()],
          ['Amount (atomic)', p.amount.toString()],
          ['Owner', p.owner],
        ],
        // The tick hint is read at send time so it matches the state the simulation sees.
        send: async (s) => {
          const prev = await prevTickHint(
            provider,
            p.auction,
            p.chain.floorQ96,
            p.maxPriceQ96,
          )
          return simulateAndSend(
            new Contract(p.auction, AUCTION_ABI, s),
            'submitBid',
            [p.maxPriceQ96, p.amount, p.owner, prev, '0x'],
          )
        },
      })
  }
  return out
}
