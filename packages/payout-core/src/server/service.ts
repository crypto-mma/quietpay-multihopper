import { createHash } from "node:crypto";
import { DEFAULT_LIMITS, type BatchIssue, type BatchLimits, type PayoutRow, parseBatch } from "../csv.ts";
import { isPayableWallet, isPayerWallet } from "../address.ts";
import { DEVNET_USDC_MINT, USDC_MINT } from "../money.ts";
import { type Receipt, issueReceipt } from "../receipt.ts";
import { type PayoutProgress, describeStatus, isPaid, isTerminal, statusFromV2, transition } from "../status.ts";
import { type LedgerVolume, type Reconciliation, ledgerVolume, reconcile } from "../volume.ts";
import { MultiHopperError, type CreateTransferV2, type MultiHopperClient, type TransferV2, type UsageRange } from "./client.ts";
import { type BatchStore, type LedgerBatch, toVolumeRecord } from "./batch-store.ts";
import type { PayoutMatcher } from "./payout-matcher.ts";

/** How far outside our own start and close times a payout's block time may be. */
const MATCH_BEFORE_MS = 60_000;
const MATCH_AFTER_MS = 10 * 60_000;

export class InvalidBatchError extends Error {
  readonly issues: BatchIssue[];
  constructor(issues: BatchIssue[]) {
    super(issues.map((issue) => (issue.line === null ? issue.message : `Line ${issue.line}: ${issue.message}`)).join("\n"));
    this.name = "InvalidBatchError";
    this.issues = issues;
  }
}

/** Money sent back to the sender or to us is not a payout. Real money is never moved for it. */
export class SelfDealingError extends Error {
  readonly externalIds: string[];
  constructor(externalIds: string[]) {
    super(`These payouts go back to the payer, the refund wallet or QuietPay, so nothing was sent: ${externalIds.join(", ")}`);
    this.name = "SelfDealingError";
    this.externalIds = externalIds;
  }
}

export interface ServiceOptions {
  client: MultiHopperClient;
  ledger: BatchStore;
  limits?: BatchLimits;
  /** Finds payout transactions on chain. Needs an RPC endpoint for the same network as the client. */
  matcher?: PayoutMatcher;
  /** Wallets run by QuietPay. With real money, a payout to one of them is refused. */
  ownWallets?: readonly string[];
  /** Replaces the USDC mint that belongs to the client's environment. */
  usdcMint?: string;
  now?: () => Date;
}

export interface SubmitInput {
  csv: string;
  payer: string;
  refundAddress?: string;
  hopCount?: number;
}

interface Read {
  result: Promise<LedgerBatch | null>;
  /** One more read, shared by everyone who asked while `result` was on its way. */
  next: Promise<LedgerBatch | null> | null;
}

export class PayoutService {
  readonly #client: MultiHopperClient;
  readonly #ledger: BatchStore;
  readonly #options: ServiceOptions;
  readonly #reads = new Map<string, Read>();

  constructor(options: ServiceOptions) {
    this.#client = options.client;
    this.#ledger = options.ledger;
    this.#options = options;
  }

  /** Validate, reserve every external_id on disk, then ask MultiHopper for one payment address. */
  async submit(input: SubmitInput): Promise<LedgerBatch> {
    const { payer, csv } = input;
    const refundAddress = input.refundAddress ?? payer;
    // A refund may return to a multisig payer. Any other off-curve refund address is likely a token account.
    if (!isPayerWallet(payer) || (refundAddress !== payer && !isPayableWallet(refundAddress))) {
      throw new Error("The payer and refund wallets must be Solana wallets.");
    }
    const limits = this.#options.limits ?? DEFAULT_LIMITS;
    const fileIds: string[] = [];
    parseBatch(csv, limits, (id) => {
      fileIds.push(id);
      return false;
    });
    const held = new Set(await this.#ledger.heldIds(fileIds));
    const parsed = parseBatch(csv, limits, (id) => held.has(id));
    if (!parsed.ok) throw new InvalidBatchError(parsed.issues);

    const { rows, totalRaw } = parsed;
    const ids = rows.map((row) => row.externalId);
    const selfDealing = this.#selfDealing(rows, payer, refundAddress);
    if (!this.#client.isTestMode && selfDealing.length > 0) throw new SelfDealingError(selfDealing);
    const attempt = (await this.#ledger.previousAttempts(ids)) + 1;
    const terms = {
      payer,
      refundAddress,
      amount: totalRaw.toString(),
      tokenMint: this.#options.usdcMint ?? (this.#client.environment === "devnet" ? DEVNET_USDC_MINT : USDC_MINT),
      destinations: rows.map((row) => ({ address: row.wallet, amount: row.amountRaw.toString() })),
      hopCount: input.hopCount ?? 3,
    };
    const digest = createHash("sha256").update(JSON.stringify([this.#client.environment, terms, ids, attempt])).digest("hex");
    const batchRef = `qp-${digest.slice(0, 40)}`;
    const request: CreateTransferV2 = { ...terms, referenceId: batchRef };
    const at = (this.#options.now?.() ?? new Date()).toISOString();

    const batch: LedgerBatch = {
      batchRef,
      environment: this.#client.environment,
      isTestMode: this.#client.isTestMode,
      rows,
      request,
      idempotencyKey: batchRef,
      status: "reserved",
      transferId: null,
      payment: null,
      fees: null,
      payouts: null,
      payoutSignatures: {},
      circular: selfDealing.length > 0,
      needsReview: null,
      createdAt: at,
      updatedAt: at,
      closedAt: null,
    };
    await this.#ledger.reserve(batch);
    return this.#create(batch);
  }

  /** After a crash or a lost answer: find the transfer, or send the identical request again. */
  async resume(batchRef: string): Promise<LedgerBatch> {
    const batch = await this.#find(batchRef);
    if (batch.status !== "reserved" && batch.status !== "create_unknown") return batch;
    const { payer, refundAddress } = batch.request;
    const selfDealing = this.#selfDealing(batch.rows, payer, refundAddress);
    if (!batch.isTestMode && selfDealing.length > 0) throw new SelfDealingError(selfDealing);
    const existing = await this.#client.findByReference(batchRef, batch.createdAt);
    return existing ? this.#record(batchRef, existing) : this.#create(batch);
  }

  /**
   * Reads the transfer and moves the ledger forward. The only way a payout becomes delivered.
   * Calls for the same transfer share one read. If that read did not see the end of the payout, it
   * may be older than the event behind a later call, so those later calls share one more.
   */
  refresh(transferId: string): Promise<LedgerBatch | null> {
    const running = this.#reads.get(transferId);
    if (running) {
      running.next ??= running.result.then((batch) =>
        batch === null || isTerminal(batch.status) ? batch : this.refresh(transferId),
      );
      return running.next;
    }
    const result = this.#read(transferId).finally(() => this.#reads.delete(transferId));
    this.#reads.set(transferId, { result, next: null });
    return result;
  }

  /** Fills in the on-chain transaction of each delivered payout that has exactly one match. */
  async matchPayouts(batchRef: string): Promise<LedgerBatch> {
    const { matcher } = this.#options;
    if (!matcher) throw new Error("Payout matching needs a Solana RPC endpoint.");
    const batch = await this.#find(batchRef);
    if (!isPaid(batch.status)) return batch;

    const others = (await this.#ledger.batches()).filter((other) => other.batchRef !== batchRef);
    const from = new Date(Date.parse(batch.createdAt) - MATCH_BEFORE_MS).toISOString();
    const to = new Date(Date.parse(batch.closedAt ?? batch.updatedAt) + MATCH_AFTER_MS).toISOString();
    const found: Record<string, string> = {};
    for (const { externalId, wallet, amountRaw } of batch.rows) {
      if (batch.payoutSignatures[externalId]) continue;
      // One transaction can pay many wallets, but it pays each wallet only once.
      const used = others.flatMap((other) =>
        other.rows.filter((row) => row.wallet === wallet).map((row) => other.payoutSignatures[row.externalId] ?? ""),
      );
      const signature = await matcher.find({ wallet, mint: batch.request.tokenMint, amountRaw, from, to }, new Set(used));
      if (signature) found[externalId] = signature;
    }
    if (Object.keys(found).length === 0) return batch;
    return this.#update(batchRef, (current) => ({ ...current, payoutSignatures: { ...found, ...current.payoutSignatures } }));
  }

  /** One receipt per recipient, with the payout transaction when it has been matched. */
  async receipts(batchRef: string): Promise<Receipt[]> {
    const { rows, isTestMode, status, transferId, payoutSignatures, updatedAt } = await this.#find(batchRef);
    const mode = isTestMode ? "devnet" : "production";
    return Promise.all(
      rows.map((row) =>
        issueReceipt({ row, mode, status, transferId, payoutSignature: payoutSignatures[row.externalId] ?? null, updatedAt }),
      ),
    );
  }

  async volume(): Promise<LedgerVolume> {
    return ledgerVolume((await this.#ledger.batches()).map(toVolumeRecord));
  }

  async reconcile(range?: UsageRange): Promise<Reconciliation> {
    return reconcile(await this.volume(), await this.#client.getUsage(range));
  }

  /** The external_ids of payouts that would only move money back to the sender or to us. */
  #selfDealing(rows: readonly PayoutRow[], payer: string, refundAddress: string): string[] {
    const ours = new Set([payer, refundAddress, ...(this.#options.ownWallets ?? [])]);
    return rows.filter((row) => ours.has(row.wallet)).map((row) => row.externalId);
  }

  async #find(batchRef: string): Promise<LedgerBatch> {
    const batch = await this.#ledger.get(batchRef);
    if (!batch) throw new Error(`No payout ${batchRef}`);
    return batch;
  }

  async #read(transferId: string): Promise<LedgerBatch | null> {
    const batch = await this.#ledger.findByTransferId(transferId);
    return batch ? this.#record(batch.batchRef, await this.#client.getTransfer(transferId)) : null;
  }

  async #create({ batchRef, request, idempotencyKey }: LedgerBatch): Promise<LedgerBatch> {
    let transfer: TransferV2;
    try {
      transfer = await this.#client.create(request, idempotencyKey);
    } catch (error) {
      if (error instanceof MultiHopperError) {
        const status = error.outcomeUnknown ? "create_unknown" : "create_rejected";
        // Another resume may have found the transfer while this one failed. Its answer stands.
        await this.#update(batchRef, (current) => (current.transferId === null ? { ...current, status } : current));
      }
      throw error;
    }
    return this.#record(batchRef, transfer);
  }

  #record(batchRef: string, transfer: TransferV2): Promise<LedgerBatch> {
    return this.#update(batchRef, (batch) => applyTransfer(batch, transfer));
  }

  #update(batchRef: string, change: (current: LedgerBatch) => LedgerBatch): Promise<LedgerBatch> {
    const at = (this.#options.now?.() ?? new Date()).toISOString();
    return this.#ledger.update(batchRef, (current) => {
      const next = { ...change(current), updatedAt: at };
      return isTerminal(next.status) ? { ...next, closedAt: next.closedAt ?? at } : next;
    });
  }
}

/** The batch after one more look at its transfer. Never moves a payout backwards. */
function applyTransfer(batch: LedgerBatch, transfer: TransferV2): LedgerBatch {
  const payouts = furthest(batch.payouts, transfer.progress?.payouts ?? null);
  const reported = statusFromV2(transfer.status, transfer.refundReason, payouts);
  const mismatch = transfer.amount !== batch.request.amount || transfer.tokenMint !== batch.request.tokenMint;
  const step = transition(batch.status, reported ?? batch.status);

  let needsReview = batch.needsReview;
  if (mismatch) needsReview = "MultiHopper returned a different amount or token than we asked for.";
  else if (reported === null) needsReview = `Unknown MultiHopper status "${transfer.status}".`;
  // `create_rejected` frees the external_ids, so a transfer that exists after all has to hold them again.
  else if (step.conflict || batch.status === "create_rejected") {
    needsReview = `Closed as "${describeStatus(batch.status).label}", later reported as "${describeStatus(reported).label}".`;
  }
  return {
    ...batch,
    status: mismatch ? batch.status : step.status,
    transferId: transfer.transferId,
    payment: transfer.payment ?? batch.payment,
    fees: transfer.fees,
    payouts,
    needsReview,
  };
}

/** An answer that arrives late must not lower the paid count: a count of zero frees the external_ids. */
function furthest(known: PayoutProgress | null, reported: PayoutProgress | null): PayoutProgress | null {
  return known && reported && known.paid > reported.paid ? known : (reported ?? known);
}
