import type { StatusTone } from "./status.ts";

/** Supported Solana clusters for QuietPay's hosted endpoints and interface. */
export type Cluster = "devnet" | "mainnet-beta";

/** Non-secret runtime config returned by `GET /api/config`. */
export interface HostedConfig {
  cluster: Cluster;
  liveEnabled: boolean;
  usdcMint: string;
  webhookPath: string;
}

/** The answer of `GET /api/quote`: what MultiHopper answered. Raw units as text, because JSON has no bigint. */
export interface HostedQuote {
  network: Cluster;
  people: number;
  deliveredRaw: string;
  feeRaw: string;
  partnerShareRaw: string;
  payerSendsRaw: string;
  solUpFrontLamports: string;
  solRefundableLamports: string;
  quotedAt: string;
}

/** Request body for `POST /api/payouts` in mainnet-beta mode. Carries no CSV names, purposes or external_ids. */
export interface HostedPayoutRequest {
  payer: string;
  refundAddress?: string;
  hopCount?: number;
  idempotencyKey: string;
  destinations: { address: string; amount: string }[];
}

/** Payment details returned by `POST /api/payouts` so the payer's wallet can sign one deposit transaction. */
export interface HostedPayoutPayment {
  address: string;
  tokenAccount?: string | undefined;
  amount: string;
  solAmount: string;
  received: string;
  payBy: string;
}

/** Answer of `POST /api/payouts`. */
export interface HostedPayoutResponse {
  cluster: "mainnet-beta";
  transferId: string;
  referenceId: string | null;
  status: string;
  tokenMint: string;
  amount: string;
  payment: HostedPayoutPayment;
  fees: {
    platformFee: string;
    hopFeeLamports: string;
    networkFeeLamports: string;
    screeningFeeLamports: string;
    intermediateHops: number;
  };
  screening?: { screens: number; feeLamports: string } | undefined;
  deadline?: string | undefined;
  recentBlockhash: string;
  lastValidBlockHeight: number;
}

/** Answer of `GET /api/payouts?transferId=...`. */
export interface HostedPayoutStatusResponse {
  cluster: "mainnet-beta";
  transferId: string;
  rawStatus: string;
  status: string;
  label: string;
  detail: string;
  tone: StatusTone;
  payouts: { paid: number; total: number } | null;
  refundReason: string | null;
}

/** Answer of `GET /api/payouts?blockhash=1`. */
export interface HostedBlockhashResponse {
  cluster: "mainnet-beta";
  recentBlockhash: string;
  lastValidBlockHeight: number;
}
