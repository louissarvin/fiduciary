import { env } from '@/env'

const apiUrl = env.VITE_API_URL.replace(/\/$/, '')

export const config = {
  appName: 'Fiduciary',
  appDescription:
    'An independent auditor and bankruptcy trustee for AI agents on Hedera. Read the books, see the risk, wind down fairly.',
  apiUrl,
  // ngrok's free plan answers browser fetches with an HTML interstitial unless this header is present.
  apiHeaders: (/\.ngrok(-free)?\.(app|dev)$/.test(new URL(apiUrl).hostname)
    ? { 'ngrok-skip-browser-warning': '1' }
    : {}) as Record<string, string>,
  walletConnectProjectId: env.VITE_WALLETCONNECT_PROJECT_ID,
  sepoliaRpcUrl: env.VITE_SEPOLIA_RPC_URL,
  hederaRpcUrl: env.VITE_HEDERA_RPC_URL,
  mirrorUrl: 'https://testnet.mirrornode.hedera.com',
  hashscanBase: 'https://hashscan.io/testnet',
  sepoliaScanBase: 'https://sepolia.etherscan.io',
  pluginPackage: 'fiduciary-agent-kit-plugin',
} as const
