import { type BatchStore, Ledger, type LedgerBatch } from "../src/server/index.ts";

/**
 * Stands in for a hosted database: every call takes time, and writes queue behind one lock the way
 * transactions on the same rows do. It shows the service does not rely on an instant store.
 */
export class SlowStore implements BatchStore {
  readonly #data = new Ledger();
  #lock: Promise<unknown> = Promise.resolve();

  async #read<T>(work: () => Promise<T>): Promise<T> {
    await new Promise((resolve) => setTimeout(resolve, 2));
    const result = await work();
    await new Promise((resolve) => setTimeout(resolve, 2));
    return result;
  }

  #write<T>(work: () => Promise<T>): Promise<T> {
    const result = this.#lock.then(() => this.#read(work));
    this.#lock = result.catch(() => undefined);
    return result;
  }

  batches = () => this.#read(() => this.#data.batches());
  get = (batchRef: string) => this.#read(() => this.#data.get(batchRef));
  findByTransferId = (transferId: string) => this.#read(() => this.#data.findByTransferId(transferId));
  heldIds = (ids: readonly string[]) => this.#read(() => this.#data.heldIds(ids));
  previousAttempts = (ids: readonly string[]) => this.#read(() => this.#data.previousAttempts(ids));
  reserve = (batch: LedgerBatch) => this.#write(() => this.#data.reserve(batch));
  update = (batchRef: string, change: (current: LedgerBatch) => LedgerBatch) => this.#write(() => this.#data.update(batchRef, change));
}
