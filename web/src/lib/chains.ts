// Fixed testnet addresses. Sources: research/25 (CCA), research/12 (ERC-8004), backend cca-params.ts.
export const HEDERA = {
  chainId: 296,
  identityRegistry: '0x8004A818BFB912233c491871b3d84c89A494BD9e',
  reputationRegistry: '0x8004B663056A597Dffe9eCcC1965A193B7388713',
  usdcTokenId: '0.0.429274',
  hbarAsset: '0.0.0',
  network: 'hedera:testnet',
} as const

export const SEPOLIA = { chainId: 11155111 } as const

export const CCA = {
  lens: '0xc3C65F5453A3674aDb693cbdA3C842545cD30f53',
  permit2: '0x000000000022D473030F116dDEE9F6B43aC78BA3',
} as const

export const FIDUCIARY_AGENT_ID = '245'

export const HEDERA_ID = /^0\.0\.(?:0|[1-9]\d{0,18})$/
export const EVM_ADDRESS = /^0x[0-9a-fA-F]{40}$/
