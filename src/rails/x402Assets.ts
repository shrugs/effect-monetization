/** The token a dollar price is charged in on a network, and what a payer needs beside its address to sign for it. */
interface Asset {
  /** The token's contract. */
  readonly asset: string
  readonly decimals: number
  /**
   * A requirement's `extra`: the token's EIP-712 domain (`name`, `version`), and `assetTransferMethod` where the
   * token has no EIP-3009 and is moved by Permit2 instead.
   */
  readonly extra: Readonly<Record<string, string>>
}

const eip3009 = (asset: string, name: string, version: string): Asset => ({
  asset,
  decimals: 6,
  extra: { name, version }
})

/** A token without EIP-3009. Its EIP-712 domain is only sent where it has EIP-2612's `permit`. */
const permit2 = (asset: string, decimals: number, domain: Readonly<Record<string, string>>): Asset => ({
  asset,
  decimals,
  extra: { ...domain, assetTransferMethod: "permit2" }
})

/** Each EVM network's dollar stablecoin (USDC on most), as `@x402/evm` 2.29.0 has its default assets. */
export const ASSETS = {
  // Base
  "eip155:8453": eip3009("0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913", "USD Coin", "2"),
  // Base Sepolia
  "eip155:84532": eip3009("0x036CbD53842c5426634e7929541eC2318f3dCF7e", "USDC", "2"),
  // Ethereum
  "eip155:1": eip3009("0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48", "USD Coin", "2"),
  // Avalanche C-Chain
  "eip155:43114": eip3009("0xB97EF9Ef8734C71904D8002F8b6Bc66Dd9c48a6E", "USD Coin", "2"),
  // MegaETH: MegaUSD
  "eip155:4326": permit2("0xFAfDdbb3FC7688494971a79cc65DCa3EF82079E7", 18, { name: "MegaUSD", version: "1" }),
  // Monad
  "eip155:143": eip3009("0x754704Bc059F8C67012fEd69BC8A327a5aafb603", "USDC", "2"),
  // Monad testnet
  "eip155:10143": eip3009("0x534b2f3A21130d7a60830c2Df862319e593943A3", "USDC", "2"),
  // Stable: USDT0
  "eip155:988": eip3009("0x779Ded0c9e1022225f8E0630b35a9b54bE713736", "USDT0", "1"),
  // Stable testnet: USDT0
  "eip155:2201": eip3009("0x78Cf24370174180738C5B8E352B6D14c83a6c9A9", "USDT0", "1"),
  // Polygon
  "eip155:137": eip3009("0x3c499c542cEF5E3811e1192ce70d8cC03d5c3359", "USD Coin", "2"),
  // Arbitrum One
  "eip155:42161": eip3009("0xaf88d065e77c8cC2239327C5EDb3A432268e5831", "USD Coin", "2"),
  // Arbitrum Sepolia
  "eip155:421614": eip3009("0x75faf114eafb1BDbe2F0316DF893fd58CE46AA4d", "USD Coin", "2"),
  // Mezo: mUSD
  "eip155:31612": permit2("0xdD468A1DDc392dcdbEf6db6e34E89AA338F9F186", 18, { name: "Mezo USD", version: "1" }),
  // Mezo testnet: mUSD
  "eip155:31611": permit2("0x118917a40FAF1CD7a13dB0Ef56C86De7973Ac503", 18, { name: "Mezo USD", version: "1" }),
  // Radius: SBC
  "eip155:723487": permit2("0x33ad9e4BD16B69B5BFdED37D8B5D9fF9aba014Fb", 6, { name: "Stable Coin", version: "1" }),
  // Radius testnet: SBC
  "eip155:72344": permit2("0x33ad9e4BD16B69B5BFdED37D8B5D9fF9aba014Fb", 6, { name: "Stable Coin", version: "1" }),
  // ADI Chain: USDC.e
  "eip155:36900": eip3009("0x9cb8142aEBBcdc60AF7c97Af897A67A8f3CA71C2", "USDC.e", "2"),
  // HPP: USDC.e
  "eip155:190415": eip3009("0x401eCb1D350407f13ba348573E5630B83638E30D", "Bridged USDC", "2"),
  // HPP Sepolia: USDC.e
  "eip155:181228": eip3009("0x401eCb1D350407f13ba348573E5630B83638E30D", "Bridged USDC", "2"),
  // XDC
  "eip155:50": eip3009("0xfA2958CB79b0491CC627c1557F441eF849Ca8eb1", "USDC", "2"),
  // XDC Apothem testnet
  "eip155:51": eip3009("0xb5AB69F7bBada22B28e79C8FFAECe55eF1c771D4", "USDC", "2"),
  // Igra: USDC without EIP-3009 or EIP-2612
  "eip155:38833": permit2("0xA5b8BF902b2844dA17d4506cc827F7F1681735E7", 6, {}),
  // Flare: USD₮0
  "eip155:14": eip3009("0xe7cd86e13AC4309349F30B3435a9d337750fC82D", "USD₮0", "1"),
  // Celo
  "eip155:42220": eip3009("0xcebA9300f2b948710d2653dD7B07f33A8B32118C", "USDC", "2"),
  // Celo Sepolia
  "eip155:11142220": eip3009("0x01C5C0122039549AD1493B8220cABEdD739BC44E", "USDC", "2"),
  // Sei
  "eip155:1329": eip3009("0xe15fC38F6D8c56aF07bbCBe3BAf5708A2Bf42392", "USDC", "2"),
  // Sei testnet
  "eip155:1328": eip3009("0x4fCF1784B31630811181f670Aea7A7bEF803eaED", "USDC", "2"),
  // Arc
  "eip155:5042": eip3009("0x3600000000000000000000000000000000000000", "USDC", "2"),
  // Arc testnet
  "eip155:5042002": eip3009("0x3600000000000000000000000000000000000000", "USDC", "2")
} satisfies Record<`eip155:${number}`, Asset>
