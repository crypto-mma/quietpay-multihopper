import type { PayoutRow } from "../csv.ts";
import { type PayoutProgress, type PayoutStatus, paidNobody } from "../status.ts";
import type { VolumeRecord } from "../volume.ts";
import type { CreateTransferV2, Environment, TransferV2 } from "./client.ts";

/** One batch is one MultiHopper transfer and one customer payment. */
export interface LedgerBatch {
  batchRef: string;
  environment: Environment;
  isTestMode: boolean;
  rows: PayoutRow[];
  request: CreateTransferV2;
  idempotencyKey: string;
  status: PayoutStatus;
  transferId: string | null;
  /** Where and how much the customer pays. MultiHopper stops returning it once the payment arrives. */
  payment: NonNullable<TransferV2["payment"]> | null;
  fees: TransferV2["fees"] | null;
  payouts: PayoutProgress | null;
  /** external_id to the finalized transaction that paid it, once matched on chain. */
  payoutSignatures: Record<string, string>;
  circular: boolean;
  /** Set when reports disagree and a person has to look before anything else happens. */
  needsReview: string | null;
  createdAt: string;
  updatedAt: string;
  /** When we first saw the payout closed. */
  closedAt: string | null;
}

export class DuplicatePayoutError extends Error {
  readonly externalIds: string[];
  constructor(externalIds: string[]) {
    super(`Already in an earlier payout, not sent again: ${externalIds.join(", ")}`);
    this.name = "DuplicatePayoutError";
    this.externalIds = externalIds;
  }
}

/**
 * Where payouts are remembered. Any implementation has to pass test/batch-store.contract.ts.
 *
 * An external_id is held while any batch that contains it is not `canPayAgain`. At most one batch
 * may reserve a held id, across every server process, so the check and the write of `reserve`
 * belong in one transaction. docs/BATCH-STORE.md has the Postgres tables and locks.
 */
export interface BatchStore {
  batches(): Promise<LedgerBatch[]>;
  get(batchRef: string): Promise<LedgerBatch | undefined>;
  findByTransferId(transferId: string): Promise<LedgerBatch | undefined>;
  /** The ids among these that a batch holds because it paid, is running, or might have paid. */
  heldIds(externalIds: readonly string[]): Promise<string[]>;
  /** How many batches used any of these ids before. Gives a deliberate second try its own key. */
  previousAttempts(externalIds: readonly string[]): Promise<number>;
  /**
   * Durably adds a new batch, or throws DuplicatePayoutError and writes nothing. Of two calls that
   * share an id, exactly one succeeds. A batchRef that already exists is refused.
   */
  reserve(batch: LedgerBatch): Promise<void>;
  /**
   * Applies `change` to the current batch and saves the result while the row is locked, so two
   * writers cannot overwrite each other. `change` must be pure and keep batchRef and rows.
   */
  update(batchRef: string, change: (current: LedgerBatch) => LedgerBatch): Promise<LedgerBatch>;
}

/** Only a closed payout that provably paid nobody frees its external_ids. */
export function canPayAgain(batch: LedgerBatch): boolean {
  return batch.needsReview === null && paidNobody(batch.status, batch.payouts);
}

export function toVolumeRecord(batch: LedgerBatch): VolumeRecord {
  return {
    transferRef: batch.transferId ?? batch.batchRef,
    chain: "solana",
    isTestMode: batch.isTestMode,
    status: batch.status,
    principalRaw: BigInt(batch.request.amount),
    collectedFeeRaw: BigInt(batch.fees?.platformFee ?? 0) / 2n,
    circular: batch.circular,
    hasBusinessPurpose: batch.rows.every((row) => row.purpose !== ""),
  };
}
