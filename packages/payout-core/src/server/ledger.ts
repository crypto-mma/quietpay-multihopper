import { appendFileSync, existsSync, readFileSync, statSync, truncateSync } from "node:fs";
import { type BatchStore, DuplicatePayoutError, type LedgerBatch, canPayAgain } from "./batch-store.ts";

const NEWLINE = 10;

/**
 * Batch store for local development: an append-only JSON Lines file, or memory when there is no
 * path. Every state is on disk before the next network call. Each operation runs without yielding,
 * which makes it atomic inside one process. Two processes must not share a file.
 */
export class Ledger implements BatchStore {
  readonly #path: string | null;
  readonly #batches = new Map<string, LedgerBatch>();

  constructor(path: string | null = null) {
    this.#path = path;
    if (path !== null && existsSync(path)) this.#load(path);
  }

  batches(): Promise<LedgerBatch[]> {
    return Promise.resolve([...this.#batches.values()]);
  }

  get(batchRef: string): Promise<LedgerBatch | undefined> {
    return Promise.resolve(this.#batches.get(batchRef));
  }

  findByTransferId(transferId: string): Promise<LedgerBatch | undefined> {
    return Promise.resolve([...this.#batches.values()].find((batch) => batch.transferId === transferId));
  }

  heldIds(externalIds: readonly string[]): Promise<string[]> {
    return Promise.resolve(this.#held(externalIds));
  }

  previousAttempts(externalIds: readonly string[]): Promise<number> {
    const wanted = new Set(externalIds);
    const used = [...this.#batches.values()].filter((batch) => batch.rows.some((row) => wanted.has(row.externalId)));
    return Promise.resolve(used.length);
  }

  reserve(batch: LedgerBatch): Promise<void> {
    return atomically(() => {
      const held = this.#held(batch.rows.map((row) => row.externalId));
      if (held.length > 0) throw new DuplicatePayoutError(held);
      if (this.#batches.has(batch.batchRef)) throw new Error(`Payout ${batch.batchRef} already exists`);
      this.#write(batch);
    });
  }

  update(batchRef: string, change: (current: LedgerBatch) => LedgerBatch): Promise<LedgerBatch> {
    return atomically(() => {
      const current = this.#batches.get(batchRef);
      if (!current) throw new Error(`No payout ${batchRef}`);
      const next = change(current);
      this.#write(next);
      return next;
    });
  }

  #held(externalIds: readonly string[]): string[] {
    const open = [...this.#batches.values()].filter((batch) => !canPayAgain(batch));
    const held = new Set(open.flatMap((batch) => batch.rows.map((row) => row.externalId)));
    return externalIds.filter((id) => held.has(id));
  }

  #write(batch: LedgerBatch): void {
    if (this.#path !== null) append(this.#path, `${JSON.stringify(batch, replace)}\n`);
    this.#batches.set(batch.batchRef, batch);
  }

  #load(path: string): void {
    const bytes = readFileSync(path);
    const end = bytes.lastIndexOf(NEWLINE) + 1;
    const lines = bytes.subarray(0, end).toString("utf8").split("\n");
    for (const [index, line] of lines.entries()) {
      if (line === "") continue;
      const batch = parseLine(line);
      // Skipping a damaged line could free ids that were already paid, so a person has to look.
      if (!batch) throw new Error(`Payout ledger ${path} is damaged at line ${index + 1}. Restore it from a backup.`);
      this.#batches.set(batch.batchRef, batch);
    }
    if (end < bytes.length) this.#recoverTail(path, bytes.subarray(end), end);
  }

  /**
   * A crash during an append leaves a last line without its newline. The write never returned, so
   * no request depended on it: keep the line if it is whole, otherwise set it aside and cut it off.
   */
  #recoverTail(path: string, tail: Buffer, start: number): void {
    const batch = parseLine(tail.toString("utf8"));
    if (batch) {
      appendFileSync(path, "\n", { flush: true });
      this.#batches.set(batch.batchRef, batch);
      return;
    }
    appendFileSync(`${path}.torn`, Buffer.concat([tail, Buffer.from("\n")]), { flush: true, mode: 0o600 });
    truncateSync(path, start);
  }
}

/** Runs now, without yielding, and turns a throw into a rejection. */
function atomically<T>(work: () => T): Promise<T> {
  return new Promise((resolve) => {
    resolve(work());
  });
}

/** A failed append (a full disk, say) may leave half a line. Remove it so the next line starts clean. */
function append(path: string, line: string): void {
  const size = existsSync(path) ? statSync(path).size : 0;
  try {
    appendFileSync(path, line, { flush: true, mode: 0o600 });
  } catch (error) {
    if (existsSync(path)) truncateSync(path, size);
    throw error;
  }
}

function parseLine(line: string): LedgerBatch | null {
  try {
    const value = JSON.parse(line, revive) as Partial<LedgerBatch> | null;
    const isBatch = typeof value?.batchRef === "string" && typeof value.status === "string" && Array.isArray(value.rows);
    return isBatch ? (value as LedgerBatch) : null;
  } catch {
    return null;
  }
}

function replace(_key: string, value: unknown): unknown {
  return typeof value === "bigint" ? { $bigint: value.toString() } : value;
}

function revive(_key: string, value: unknown): unknown {
  if (value !== null && typeof value === "object" && "$bigint" in value) return BigInt(String(value.$bigint));
  return value;
}
