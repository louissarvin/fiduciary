import { createEnv } from '@t3-oss/env-core'
import { z } from 'zod'

export const env = createEnv({
  clientPrefix: 'VITE_',
  client: {
    VITE_API_URL: z.url().default('http://localhost:3700'),
    VITE_WALLETCONNECT_PROJECT_ID: z.string().min(1).optional(),
    VITE_SEPOLIA_RPC_URL: z
      .url()
      .default('https://ethereum-sepolia-rpc.publicnode.com'),
    VITE_HEDERA_RPC_URL: z.url().default('https://testnet.hashio.io/api'),
  },
  runtimeEnv: import.meta.env,
  emptyStringAsUndefined: true,
})
