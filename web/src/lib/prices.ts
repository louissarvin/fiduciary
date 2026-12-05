import type { Price } from '@/lib/api/client'
import { formatHbar, formatUsdMicro } from '@/utils/format'

export const describePrice = (p: Price) =>
  p.hbarTinybar
    ? `${formatUsdMicro(p.usdc)} in USDC, or about ${formatHbar(p.hbarTinybar)}`
    : `${formatUsdMicro(p.usdc)} in USDC`
