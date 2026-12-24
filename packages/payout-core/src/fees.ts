/**
 * Local preview of MultiHopper v2 pricing (https://dev-docs.multihopper.com/concepts/pricing).
 * The create response is authoritative; this only lets people see the cost while they edit.
 *
 * Real devnet quotes differ from the published prices in four places, so both sets of rules are here.
 * Which of them production uses is not known until a production key returns a quote.
 */
const RULES = {
  published: { screensHopWallets: false, lastHopIsRecipient: true, fixedTransactions: 3, tokenAccountLamports: 1_500_000n },
  /** Gives the screens, hops and network fee of every quote read on 2026-12-24, see docs/MULTIHOPPER-API.md. */
  devnet: { screensHopWallets: true, lastHopIsRecipient: false, fixedTransactions: 4, tokenAccountLamports: 754_475n },
} as const;
export type PriceRules = keyof typeof RULES;

export const PERCENT_FEE_BPS = 50n;
export const SCREEN_FEE_CENTS = 4n;
export const HOP_FEE_LAMPORTS = 2_000_000n;
export const NETWORK_LAMPORTS_PER_TX = 7_000n;
export const HOP_FREE_UNTIL_RAW = 50_000_000n;
export const HOP_FULL_FROM_RAW = 500_000_000n;
export const LAMPORTS_PER_SOL = 1_000_000_000n;

const BPS = 10_000n;

export interface FeeInput {
  /** Amount the recipients receive, in USDC base units. USDC is valued at one dollar. */
  deliveredRaw: bigint;
  recipients: number;
  hopCount: number;
  /** Whole-cent SOL price used only to show SOL fees in dollars. */
  solPriceCents: bigint;
  /** Recipients this payer already paid within 48 hours, who are not screened again. */
  recentlyPaid?: number;
  refundIsPayer?: boolean;
  /** Recipients with no USDC token account yet. */
  newTokenAccounts?: number;
  /** Defaults to the published prices. */
  rules?: PriceRules;
}

export interface FeePreview {
  deliveredRaw: bigint;
  percentFeeRaw: bigint;
  partnerShareRaw: bigint;
  multihopperShareRaw: bigint;
  totalUsdcRaw: bigint;
  screens: number;
  screeningCents: bigint;
  screeningLamports: bigint;
  intermediateHops: number;
  hopFeeLamports: bigint;
  networkFeeLamports: bigint;
  solLamports: bigint;
}

function ceilDiv(a: bigint, b: bigint): bigint {
  return (a + b - 1n) / b;
}

export function percentFee(deliveredRaw: bigint): bigint {
  return (deliveredRaw * PERCENT_FEE_BPS) / BPS;
}

export function hopFeeLamports(deliveredRaw: bigint, intermediateHops: number): bigint {
  const full = HOP_FEE_LAMPORTS * BigInt(intermediateHops);
  if (deliveredRaw <= HOP_FREE_UNTIL_RAW) return 0n;
  if (deliveredRaw >= HOP_FULL_FROM_RAW) return full;
  return (full * (deliveredRaw - HOP_FREE_UNTIL_RAW)) / (HOP_FULL_FROM_RAW - HOP_FREE_UNTIL_RAW);
}

export function previewFees(input: FeeInput): FeePreview {
  const { deliveredRaw, recipients, hopCount, solPriceCents } = input;
  const rules = RULES[input.rules ?? "published"];
  const percentFeeRaw = percentFee(deliveredRaw);
  const partnerShareRaw = percentFeeRaw / 2n;

  const people = 1 + recipients - (input.recentlyPaid ?? 0) + (input.refundIsPayer === false ? 1 : 0);
  const screens = people + (rules.screensHopWallets ? hopCount : 0);
  const screeningCents = BigInt(screens) * SCREEN_FEE_CENTS;
  // Each screen is rounded up on its own, as in every devnet quote.
  const screeningLamports = BigInt(screens) * ceilDiv(SCREEN_FEE_CENTS * LAMPORTS_PER_SOL, solPriceCents);

  // Published: with one destination the last hop is the destination. Devnet charges for every hop.
  const intermediateHops = rules.lastHopIsRecipient && recipients === 1 ? hopCount - 1 : hopCount;
  const hopFee = hopFeeLamports(deliveredRaw, intermediateHops);
  // One transaction per hop and per payout, plus opening, screening and closing the route.
  const transactions = BigInt(hopCount + recipients + rules.fixedTransactions);
  const networkFeeLamports =
    transactions * NETWORK_LAMPORTS_PER_TX + BigInt(input.newTokenAccounts ?? 0) * rules.tokenAccountLamports;

  return {
    deliveredRaw,
    percentFeeRaw,
    partnerShareRaw,
    multihopperShareRaw: percentFeeRaw - partnerShareRaw,
    totalUsdcRaw: deliveredRaw + percentFeeRaw,
    screens,
    screeningCents,
    screeningLamports,
    intermediateHops,
    hopFeeLamports: hopFee,
    networkFeeLamports,
    solLamports: screeningLamports + hopFee + networkFeeLamports,
  };
}

export function lamportsToCents(lamports: bigint, solPriceCents: bigint): bigint {
  return ceilDiv(lamports * solPriceCents, LAMPORTS_PER_SOL);
}
