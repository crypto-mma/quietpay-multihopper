/** What the devnet preview does and does not do yet. README and the demo captions use the same sentence; `make verify` compares them. */
export const PREVIEW_SCOPE =
  "Devnet quote and webhook preview. Live mainnet payouts are off on this preview; persistent database storage is not built yet.";

/** Scope notice shown only when the server enables `MULTIHOPPER_CLUSTER=mainnet-beta` with `MULTIHOPPER_ALLOW_LIVE=true`. */
export const MAINNET_SCOPE =
  "Solana mainnet-beta live mode. Phantom signs one USDC and SOL deposit transaction; persistent database storage is not built yet.";
