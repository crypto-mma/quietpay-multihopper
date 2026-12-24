import { expect, it } from "vitest";
import { SAMPLE_CSV, SAMPLE_PAYER, USDC_MINT, parseBatch } from "../src/index.ts";
import { type BatchStore, DuplicatePayoutError, type LedgerBatch } from "../src/server/index.ts";

const rows = parseBatch(SAMPLE_CSV).rows;
const at = "2026-12-23T01:00:00.000Z";

/** A reserved batch that pays the given ids. */
export function batchOf(batchRef: string, externalIds: string[], change: Partial<LedgerBatch> = {}): LedgerBatch {
  return {
    batchRef,
    environment: "devnet",
    isTestMode: true,
    rows: externalIds.map((externalId) => ({ ...rows[0]!, externalId })),
    request: { payer: SAMPLE_PAYER, refundAddress: SAMPLE_PAYER, amount: "1", tokenMint: USDC_MINT, destinations: [], hopCount: 3, referenceId: batchRef },
    idempotencyKey: batchRef,
    status: "reserved",
    transferId: null,
    payment: null,
    fees: null,
    payouts: null,
    payoutSignatures: {},
    circular: false,
    needsReview: null,
    createdAt: at,
    updatedAt: at,
    closedAt: null,
    ...change,
  };
}

/** Every BatchStore has to pass these, whatever it writes to. */
export function describeBatchStore(open: () => BatchStore): void {
  it("returns what was reserved, with exact amounts", async () => {
    const store = open();
    const batch = batchOf("qp-1", ["a", "b"]);
    await store.reserve(batch);
    expect(await store.get("qp-1")).toEqual(batch);
    expect(await store.batches()).toEqual([batch]);
    expect(await store.get("qp-2")).toBeUndefined();
  });

  it("refuses the whole batch when one id is held, and writes nothing", async () => {
    const store = open();
    await store.reserve(batchOf("qp-1", ["a", "b"]));
    await expect(store.reserve(batchOf("qp-2", ["b", "c"]))).rejects.toMatchObject({ name: "DuplicatePayoutError", externalIds: ["b"] });
    expect(await store.batches()).toHaveLength(1);
    expect(await store.heldIds(["a", "b", "c"])).toEqual(["a", "b"]);
  });

  it("lets exactly one of many simultaneous reservations of an id through", async () => {
    const store = open();
    const tries = await Promise.allSettled(Array.from({ length: 8 }, (_, i) => store.reserve(batchOf(`qp-${i}`, [`own-${i}`, "shared"]))));
    const refused = tries.flatMap((each) => (each.status === "rejected" ? [each.reason as unknown] : []));
    expect(refused).toHaveLength(7);
    for (const reason of refused) expect(reason).toBeInstanceOf(DuplicatePayoutError);
    expect(await store.batches()).toHaveLength(1);
  });

  it("refuses a batchRef that exists, even when its ids are free", async () => {
    const store = open();
    await store.reserve(batchOf("qp-1", ["a"]));
    await store.update("qp-1", (current) => ({ ...current, status: "create_rejected" }));
    await expect(store.reserve(batchOf("qp-1", ["a"]))).rejects.toThrow("qp-1");
    expect((await store.get("qp-1"))?.status).toBe("create_rejected");
  });

  it("frees ids only when a batch closed and paid nobody", async () => {
    const store = open();
    await store.reserve(batchOf("qp-1", ["a"]));
    for (const status of ["create_unknown", "paying", "delivered", "closed_unverified", "refunded"] as const) {
      await store.update("qp-1", (current) => ({ ...current, status }));
      expect(await store.heldIds(["a"]), status).toEqual(["a"]);
    }
    await store.update("qp-1", (current) => ({ ...current, status: "refunded", payouts: { paid: 0, total: 1 } }));
    expect(await store.heldIds(["a"])).toEqual([]);
    await store.reserve(batchOf("qp-2", ["a"]));
    expect(await store.previousAttempts(["a", "z"])).toBe(2);
  });

  it("holds an id again when any earlier batch turns out to need a person", async () => {
    const store = open();
    await store.reserve(batchOf("qp-1", ["a"]));
    await store.update("qp-1", (current) => ({ ...current, status: "failed" }));
    await store.reserve(batchOf("qp-2", ["a"]));
    await store.update("qp-2", (current) => ({ ...current, status: "failed" }));
    await store.update("qp-1", (current) => ({ ...current, needsReview: "Reported delivered after all." }));
    await expect(store.reserve(batchOf("qp-3", ["a"]))).rejects.toThrow(DuplicatePayoutError);
  });

  it("loses no change when many writers update one batch", async () => {
    const store = open();
    await store.reserve(batchOf("qp-1", ["a"]));
    await Promise.all(
      Array.from({ length: 10 }, (_, i) =>
        store.update("qp-1", (current) => ({ ...current, payoutSignatures: { ...current.payoutSignatures, [i]: "sig" } })),
      ),
    );
    expect(Object.keys((await store.get("qp-1"))!.payoutSignatures)).toHaveLength(10);
  });

  it("finds a batch by its transfer and refuses to update one that is missing", async () => {
    const store = open();
    await store.reserve(batchOf("qp-1", ["a"]));
    await store.update("qp-1", (current) => ({ ...current, transferId: "t-1" }));
    expect((await store.findByTransferId("t-1"))?.batchRef).toBe("qp-1");
    expect(await store.findByTransferId("t-2")).toBeUndefined();
    await expect(store.update("qp-9", (current) => current)).rejects.toThrow("qp-9");
  });
}
