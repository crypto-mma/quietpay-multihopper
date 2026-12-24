import { USDC_MINT, formatUsdc, sum } from "./money.ts";
import type { PayoutStatus } from "./status.ts";

/**
 * Official rule: qualifying volume = collected MultiHopper percentage fees / 0.0025.
 * "Collected" is the half MultiHopper keeps (0.25%), not the 0.5% the customer pays.
 * Dividing the gross fee would double the figure. 1 / 0.0025 = 400, exact in integers.
 */
const FEE_TO_VOLUME = 400n;
export const QUALIFYING_THRESHOLD_RAW = 100_000_000_000n;

export function qualifyingVolumeRaw(collectedFeeRaw: bigint): bigint {
  return collectedFeeRaw * FEE_TO_VOLUME;
}

export interface VolumeRecord {
  transferRef: string;
  chain: "solana" | "evm";
  isTestMode: boolean;
  status: PayoutStatus;
  /** Principal once per transfer, however many hops or recipients it has. */
  principalRaw: bigint;
  /** The half of the percentage fee MultiHopper kept. */
  collectedFeeRaw: bigint;
  /** The payer is also a recipient, or both sides belong to us. */
  circular: boolean;
  hasBusinessPurpose: boolean;
}

export type ExclusionReason =
  | "test_mode"
  | "not_solana"
  | "failed"
  | "refunded"
  | "not_delivered"
  | "free"
  | "circular"
  | "no_business_purpose";

export function exclusionReason(record: VolumeRecord): ExclusionReason | null {
  if (record.isTestMode) return "test_mode";
  if (record.chain !== "solana") return "not_solana";
  if (record.status === "failed" || record.status === "create_rejected") return "failed";
  if (record.status === "refunded" || record.status === "screening_refused") return "refunded";
  if (record.status !== "delivered") return "not_delivered";
  if (record.collectedFeeRaw <= 0n) return "free";
  if (record.circular) return "circular";
  if (!record.hasBusinessPurpose) return "no_business_purpose";
  return null;
}

export interface LedgerVolume {
  qualifyingRaw: bigint;
  countedTransfers: number;
  excluded: { transferRef: string; reason: ExclusionReason }[];
}

export function ledgerVolume(records: readonly VolumeRecord[]): LedgerVolume {
  const excluded: LedgerVolume["excluded"] = [];
  const counted: bigint[] = [];
  for (const record of records) {
    const reason = exclusionReason(record);
    if (reason) excluded.push({ transferRef: record.transferRef, reason });
    else {
      const fromFees = qualifyingVolumeRaw(record.collectedFeeRaw);
      // "Count principal once": fees can lower the figure (discounts) but never lift it above principal.
      counted.push(fromFees < record.principalRaw ? fromFees : record.principalRaw);
    }
  }
  return { qualifyingRaw: sum(counted), countedTransfers: counted.length, excluded };
}

/** GET /api/v1/usage. `tokenFeesEarned` is our half of the percent fee, equal to the half MultiHopper keeps. */
export interface UsageSummary {
  totalTransfers: number;
  completedTransfers: number;
  failedTransfers: number;
  totalVolumeRaw: string;
  totalFlatFeeEarned: number;
  totalPayouts: number;
  tokenFeesEarned: { tokenMint: string; tokenDecimals: number; amountRaw: string }[];
  isTestMode: boolean;
}

export interface Reconciliation {
  state: "match" | "mismatch" | "test_mode" | "usage_missing";
  ledgerRaw: bigint;
  usageRaw: bigint | null;
  /** The smaller figure, and zero while there is nothing to check it against. */
  adoptedRaw: bigint;
  warnings: string[];
}

export function reconcile(ledger: LedgerVolume, usage: UsageSummary | null): Reconciliation {
  const ledgerRaw = ledger.qualifyingRaw;
  if (usage === null) {
    return {
      state: "usage_missing",
      ledgerRaw,
      usageRaw: null,
      adoptedRaw: 0n,
      warnings: ["MultiHopper usage has not been read, so no volume is claimed."],
    };
  }
  if (usage.isTestMode) {
    return {
      state: "test_mode",
      ledgerRaw,
      usageRaw: 0n,
      adoptedRaw: 0n,
      warnings: ["Usage comes from a test key. Test volume counts as zero."],
    };
  }

  const warnings: string[] = [];
  const usdcFees = usage.tokenFeesEarned.filter((fee) => fee.tokenMint === USDC_MINT);
  if (usdcFees.length < usage.tokenFeesEarned.length || usage.totalFlatFeeEarned > 0) {
    warnings.push("Usage includes fees in other assets. They are left out until they are priced.");
  }
  const usageRaw = qualifyingVolumeRaw(sum(usdcFees.map((fee) => BigInt(fee.amountRaw))));
  const adoptedRaw = ledgerRaw < usageRaw ? ledgerRaw : usageRaw;
  const gap = ledgerRaw < usageRaw ? usageRaw - ledgerRaw : ledgerRaw - usageRaw;
  if (gap > 0n) {
    warnings.push(`Our ledger and MultiHopper usage differ by ${formatUsdc(gap)} USD. The smaller figure is used.`);
  }
  return { state: gap > 0n ? "mismatch" : "match", ledgerRaw, usageRaw, adoptedRaw, warnings };
}
