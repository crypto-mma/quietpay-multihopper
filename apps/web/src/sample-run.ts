import {
  type LedgerVolume, type PayoutRow, type PayoutStatus, type Reconciliation, type UsageSummary, type VolumeRecord,
  USDC_MINT, isTerminal, ledgerVolume, paidNobody, percentFee, reconcile, sum, transition,
} from "@quietpay/payout-core";

/** A payout that runs only in this browser tab. No wallet, network call or money is involved. */
export type Outcome = "delivered" | "screening_refused";

export interface SampleBatch {
  csv: string;
  rows: PayoutRow[];
  totalRaw: bigint;
  outcome: Outcome;
  status: PayoutStatus;
  updatedAt: string;
}

const PATHS: Record<Outcome, readonly PayoutStatus[]> = {
  delivered: ["awaiting_payment", "screening", "in_transit", "paying", "delivered"],
  screening_refused: ["awaiting_payment", "screening", "screening_refused"],
};

export function advance(batch: SampleBatch): SampleBatch {
  if (isTerminal(batch.status)) return batch;
  const path = PATHS[batch.outcome];
  const next = path[path.indexOf(batch.status) + 1] ?? batch.status;
  return { ...batch, status: transition(batch.status, next).status, updatedAt: new Date().toISOString() };
}

export function isHeld(batches: readonly SampleBatch[], externalId: string): boolean {
  return batches.some((batch) => !paidNobody(batch.status, null) && batch.rows.some((row) => row.externalId === externalId));
}

export interface SampleVolume {
  /** What the figures would be if test mode were not excluded. Shown so the check itself is visible. */
  beforeExclusion: Reconciliation;
  counted: LedgerVolume;
  result: Reconciliation;
}

export function sampleVolume(batches: readonly SampleBatch[]): SampleVolume | null {
  const done = batches.filter((batch) => isTerminal(batch.status));
  if (done.length === 0) return null;
  const records = done.map((batch, index): VolumeRecord => ({
    transferRef: `sample-${index + 1}`,
    chain: "solana",
    isTestMode: true,
    status: batch.status,
    principalRaw: batch.totalRaw,
    collectedFeeRaw: percentFee(batch.totalRaw) / 2n,
    circular: false,
    hasBusinessPurpose: true,
  }));
  const delivered = records.filter((record) => record.status === "delivered");
  const usage: UsageSummary = {
    totalTransfers: records.length,
    completedTransfers: delivered.length,
    failedTransfers: records.length - delivered.length,
    totalVolumeRaw: sum(delivered.map((record) => record.principalRaw)).toString(),
    totalFlatFeeEarned: 0,
    totalPayouts: delivered.length,
    tokenFeesEarned: [
      { tokenMint: USDC_MINT, tokenDecimals: 6, amountRaw: sum(delivered.map((record) => record.collectedFeeRaw)).toString() },
    ],
    isTestMode: true,
  };
  const counted = ledgerVolume(records);
  return {
    beforeExclusion: reconcile(ledgerVolume(records.map((record) => ({ ...record, isTestMode: false }))), { ...usage, isTestMode: false }),
    counted,
    result: reconcile(counted, usage),
  };
}
