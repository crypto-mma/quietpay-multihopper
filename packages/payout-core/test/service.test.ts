import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DEVNET_USDC_MINT, SAMPLE_CSV, SAMPLE_PAYER, USDC_MINT, ledgerVolume } from "../src/index.ts";
import {
  type BatchStore, DuplicatePayoutError, InvalidBatchError, Ledger, MultiHopperClient, PayoutService, handleWebhook, signWebhook, toVolumeRecord, verifyWebhook,
} from "../src/server/index.ts";
import type { TransferV2 } from "../src/server/client.ts";
import { FAKE_KEY, type FakeMultiHopper, paid, startFakeMultiHopper } from "./fake-multihopper.ts";
import { SlowStore } from "./slow-store.ts";

const SECRET = "whsec_local_test";
const input = { csv: SAMPLE_CSV, payer: SAMPLE_PAYER };
let fake: FakeMultiHopper;
let waits: number[];
let dir: string;

const client = () =>
  new MultiHopperClient({ environment: "devnet", apiKey: FAKE_KEY, origin: fake.origin, sleep: (ms) => Promise.resolve(void waits.push(ms)) });
const open = () => new Ledger(join(dir, "ledger.jsonl"));
const serviceWith = (ledger: BatchStore, ownWallets: string[] = []) => new PayoutService({ client: client(), ledger, ownWallets });

beforeEach(async () => {
  fake = await startFakeMultiHopper();
  waits = [];
  dir = mkdtempSync(join(tmpdir(), "quietpay-"));
});
afterEach(async () => {
  await fake.close();
  rmSync(dir, { recursive: true });
});

describe("(a) no double payment for the same external_id", () => {
  it("refuses the same file twice", async () => {
    const service = serviceWith(open());
    await service.submit(input);
    await expect(service.submit(input)).rejects.toThrow(InvalidBatchError);
    expect(fake.created).toHaveLength(1);
  });

  it("refuses one repeated id inside an otherwise new file", async () => {
    const service = serviceWith(open());
    await service.submit(input);
    const [header, first] = SAMPLE_CSV.split("\n");
    await expect(service.submit({ ...input, csv: `${header}\n${first?.replace("2400.00", "1.00")}` })).rejects.toMatchObject({
      issues: [{ code: "already_paid", line: 2 }],
    });
    expect(fake.created).toHaveLength(1);
  });

  it.each<[string, () => BatchStore]>([
    ["a file", open],
    ["a slow store", () => new SlowStore()],
  ])("lets one of two simultaneous submits through with %s", async (_, store) => {
    const service = serviceWith(store());
    const results = await Promise.allSettled([service.submit(input), service.submit(input)]);
    expect(results.map((result) => result.status).sort()).toEqual(["fulfilled", "rejected"]);
    expect(fake.created).toHaveLength(1);
  });

  it("still refuses after a restart", async () => {
    await serviceWith(open()).submit(input);
    await expect(serviceWith(open()).submit(input)).rejects.toThrow(InvalidBatchError);
    expect(fake.created).toHaveLength(1);
  });

  it("guards the ledger itself, not only the file check", async () => {
    const ledger = open();
    const batch = await serviceWith(ledger).submit(input);
    await expect(ledger.reserve({ ...batch, batchRef: "qp-other" })).rejects.toThrow(DuplicatePayoutError);
  });

  it("retries a dropped answer with the same key and creates one transfer", async () => {
    fake.faults.push("drop_after_create");
    const batch = await serviceWith(open()).submit(input);
    expect(batch.status).toBe("awaiting_payment");
    expect(fake.created).toHaveLength(1);
    expect(new Set(fake.requests.map((request) => request.idempotencyKey)).size).toBe(1);
  });

  it("holds the ids when the outcome is unknown, then resumes the same transfer", async () => {
    fake.faults.push("drop_after_create", { status: 503, code: "MH_090" }, { status: 503, code: "MH_090" });
    const ledger = open();
    await expect(serviceWith(ledger).submit(input)).rejects.toThrow("MH_090");
    const [stuck] = await ledger.batches();
    expect(stuck?.status).toBe("create_unknown");

    const restarted = serviceWith(open());
    await expect(restarted.submit(input)).rejects.toThrow(InvalidBatchError);
    expect((await restarted.resume(stuck!.batchRef)).status).toBe("awaiting_payment");
    expect(fake.created).toHaveLength(1);
  });

  it("allows a second try only after a close that paid nobody", async () => {
    const service = serviceWith(open());
    const first = await service.submit(input);
    fake.set(first.transferId!, { status: "refunded", refundReason: "multiple_payers", progress: paid(2) });
    await service.refresh(first.transferId!);
    await expect(service.submit(input)).rejects.toThrow(InvalidBatchError);

    const other = serviceWith(new Ledger());
    const second = await other.submit({ ...input, hopCount: 4 });
    fake.set(second.transferId!, { status: "payment_window_closed" });
    await other.refresh(second.transferId!);
    const third = await other.submit({ ...input, hopCount: 4 });
    expect(third.idempotencyKey).not.toBe(second.idempotencyKey);
  });
});

describe("(b) forged webhooks", () => {
  const body = JSON.stringify({ transferId: "abc", status: "delivered" });
  const good = signWebhook(body, SECRET);

  it("accepts the documented HMAC-SHA256 hex signature", () => expect(verifyWebhook(body, good, SECRET)).toBe(true));

  it.each<[string, string, string | null, string]>([
    ["a wrong secret", body, signWebhook(body, "whsec_wrong"), SECRET],
    ["a changed body", body.replace("abc", "abd"), good, SECRET],
    ["no signature", body, null, SECRET],
    ["a short signature", body, "ab", SECRET],
    ["non-hex text of the right length", body, "z".repeat(64), SECRET],
    ["an empty configured secret", body, signWebhook(body, ""), ""],
  ])("rejects %s", (_, raw, signature, secret) => expect(verifyWebhook(raw, signature, secret)).toBe(false));

  it("answers 401 and leaves the payout alone", async () => {
    const service = serviceWith(open());
    const { transferId } = await service.submit(input);
    fake.set(transferId!, { status: "delivered", progress: paid(5) });
    const before = fake.requests.length;
    const event = JSON.stringify({ transferId, status: "delivered" });
    expect(await handleWebhook(service, SECRET, event, signWebhook(event, "whsec_wrong"))).toBe(401);
    expect((await open().findByTransferId(transferId!))?.status).toBe("awaiting_payment");
    expect(fake.requests).toHaveLength(before);
  });

  it("believes the API, not the event: a signed delivered event cannot mark an unpaid transfer", async () => {
    const service = serviceWith(open());
    const { transferId } = await service.submit(input);
    const event = JSON.stringify({ transferId, status: "delivered" });
    expect(await handleWebhook(service, SECRET, event, signWebhook(event, SECRET))).toBe(200);
    expect((await open().findByTransferId(transferId!))?.status).toBe("awaiting_payment");
  });

  it("asks for another delivery when the status cannot be read", async () => {
    const service = serviceWith(open());
    const { transferId } = await service.submit(input);
    fake.faults.push(...Array.from({ length: 3 }, () => ({ status: 503, code: "MH_091" })));
    const event = JSON.stringify({ transferId });
    expect(await handleWebhook(service, SECRET, event, signWebhook(event, SECRET))).toBe(500);
  });
});

describe("(c) screening refusal end to end", () => {
  it("stays refused, and a later delivered report is flagged for review", async () => {
    const service = serviceWith(open());
    const { transferId } = await service.submit(input);
    fake.set(transferId!, { status: "refunded", refundReason: "screening_refused" });
    expect((await service.refresh(transferId!))?.status).toBe("screening_refused");
    fake.set(transferId!, { status: "delivered", refundReason: null, progress: paid(5) });
    const after = await service.refresh(transferId!);
    expect(after?.status).toBe("screening_refused");
    expect(after?.needsReview).toContain("Refused by screening");
    expect((await service.volume()).qualifyingRaw).toBe(0n);
  });
});

describe("(d) volume from real ledger entries", () => {
  it("counts a delivered test transfer as $0 and agrees with test usage", async () => {
    const ledger = open();
    const service = serviceWith(ledger);
    const { transferId } = await service.submit(input);
    fake.set(transferId!, { status: "delivered", progress: paid(5) });
    const batch = await service.refresh(transferId!);
    expect(batch?.status).toBe("delivered");
    expect((await service.volume()).excluded).toEqual([{ transferRef: transferId, reason: "test_mode" }]);
    expect(await service.reconcile()).toMatchObject({ state: "test_mode", adoptedRaw: 0n });

    // The same entry in live mode is worth its principal once, not once per hop or recipient.
    expect(ledgerVolume([toVolumeRecord({ ...batch!, isTestMode: false })]).qualifyingRaw).toBe(4_415_000_000n);
  });
});

describe("payment instructions", () => {
  const PAYMENT = {
    address: "Pay", tokenAccount: "PayTokenAccount", amount: "4437075000", solAmount: "12332698", received: "0", payBy: "2026-12-23T01:30:00.000Z",
  };
  const FEES = { platformFee: "22075000", hopFeeLamports: "6000000", networkFeeLamports: "3856375", screeningFeeLamports: "2476323", intermediateHops: 3 };

  it("survive a page reload, a restart and a resume", async () => {
    const { batchRef } = await serviceWith(open()).submit(input);
    expect(await open().get(batchRef)).toMatchObject({ payment: PAYMENT, fees: FEES });
    expect(await serviceWith(open()).resume(batchRef)).toMatchObject({ payment: PAYMENT, fees: FEES });
  });

  it("are recovered by resume after the answer was lost", async () => {
    fake.faults.push("drop_after_create", { status: 503, code: "MH_090" }, { status: 503, code: "MH_090" });
    const ledger = open();
    await expect(serviceWith(ledger).submit(input)).rejects.toThrow();
    const [stuck] = await ledger.batches();
    expect(stuck).toMatchObject({ payment: null, fees: null });
    await serviceWith(open()).resume(stuck!.batchRef);
    expect(await open().get(stuck!.batchRef)).toMatchObject({ payment: PAYMENT, fees: FEES });
  });

  it("stay on record after MultiHopper stops returning them", async () => {
    const service = serviceWith(open());
    const { transferId, batchRef } = await service.submit(input);
    fake.set(transferId!, { status: "delivered", progress: paid(5) });
    expect(await client().getTransfer(transferId!)).not.toHaveProperty("payment");
    await service.refresh(transferId!);
    expect(await open().get(batchRef)).toMatchObject({ status: "delivered", payment: PAYMENT, fees: FEES });
  });
});

describe("money sent back to the payer, the refund wallet or us", () => {
  const [first = "", second = ""] = SAMPLE_CSV.split("\n").slice(1).map((line) => line.split(",")[3]);
  const cases: [string, Partial<typeof input> & { refundAddress?: string }, string[], string][] = [
    ["the payer", { payer: first }, [], "dec-eng-01"],
    ["the refund wallet", { refundAddress: second }, [], "dec-design-02"],
    ["a QuietPay wallet", {}, [first], "dec-eng-01"],
  ];

  /** A live client whose requests go to the fake: the real one refuses any other address. */
  function live(ledger: BatchStore, ownWallets: string[]): PayoutService {
    const send = globalThis.fetch;
    vi.stubGlobal("fetch", (url: string, init: RequestInit) => {
      const headers = new Headers(init.headers);
      headers.set("x-api-key", FAKE_KEY);
      return send(url.replace("https://multihopper.com", fake.origin), { ...init, headers });
    });
    const production = new MultiHopperClient({ environment: "production", apiKey: "mh_live_fake", allowLive: true });
    return new PayoutService({ client: production, ledger, ownWallets });
  }
  afterEach(() => vi.unstubAllGlobals());

  it.each(cases)("with real money, refuses %s before any request or record", async (_, change, own, externalId) => {
    const ledger = open();
    await expect(live(ledger, own).submit({ ...input, ...change })).rejects.toMatchObject({ name: "SelfDealingError", externalIds: [externalId] });
    expect(fake.requests).toHaveLength(0);
    expect(await ledger.batches()).toEqual([]);
  });

  it("with real money, sends a file that pays only other people", async () => {
    const batch = await live(open(), [SAMPLE_PAYER]).submit(input);
    expect(batch).toMatchObject({ environment: "production", isTestMode: false, circular: false, status: "awaiting_payment" });
  });

  it("with real money, refuses to resume a payout to a wallet that is now known to be ours", async () => {
    const ledger = open();
    fake.faults.push(...Array.from({ length: 3 }, () => ({ status: 503, code: "MH_090" })));
    const production = live(ledger, []);
    vi.useFakeTimers({ toFake: ["setTimeout"] });
    const attempt = expect(production.submit(input)).rejects.toThrow("MH_090");
    while (fake.requests.length < 3) {
      vi.advanceTimersByTime(1000);
      await new Promise((resolve) => setImmediate(resolve));
    }
    await attempt;
    vi.useRealTimers();
    const [stuck] = await ledger.batches();
    const before = fake.requests.length;
    await expect(live(ledger, [first]).resume(stuck!.batchRef)).rejects.toThrow("go back to the payer");
    expect(fake.requests).toHaveLength(before);
  });

  it.each(cases)("in test mode, still runs %s and marks it circular", async (_, change, own) => {
    expect(await serviceWith(open(), own).submit({ ...input, ...change })).toMatchObject({ circular: true, status: "awaiting_payment" });
  });
});

describe("resume when the account has more than 100 transfers", () => {
  /** A payout whose answer was lost, buried under newer transfers. */
  async function buried(others: number): Promise<string> {
    fake.faults.push("drop_after_create", { status: 503, code: "MH_090" }, { status: 503, code: "MH_090" });
    const ledger = open();
    await expect(serviceWith(ledger).submit(input)).rejects.toThrow();
    fake.addOthers(others);
    return (await ledger.batches())[0]!.batchRef;
  }
  const lists = () => fake.requests.filter((request) => request.path.includes("?limit=")).map((request) => request.path.split("?")[1]);

  it("finds the transfer when it is the last of the 100 the list can show", async () => {
    const batchRef = await buried(99);
    expect((await serviceWith(open()).resume(batchRef)).transferId).toBe(fake.created[0]?.transferId);
    expect(lists()).toEqual(["limit=100"]);
    expect(fake.created).toHaveLength(1);
  });

  it.each([100, 250])("stops instead of creating again when %i newer transfers hide it", async (others) => {
    const batchRef = await buried(others);
    await expect(serviceWith(open()).resume(batchRef)).rejects.toThrow("may still exist");
    expect(lists()).toEqual(["limit=100"]);
    expect(fake.created).toHaveLength(1);
    expect(await open().heldIds(["dec-eng-01"])).toEqual(["dec-eng-01"]);
  });

  it("stops reading at transfers older than the payout", async () => {
    await serviceWith(open()).submit(input);
    fake.addOthers(250);
    const later = new Date(Date.now() + 3_600_000).toISOString();
    expect(await client().findByReference("qp-unknown", later)).toBeNull();
    expect(lists()).toEqual(["limit=100"]);
  });
});

describe("MH_091, an underfunded rewards wallet", () => {
  const empty = { status: 503, code: "MH_091" };

  it("fails once, says what to top up and frees the ids", async () => {
    fake.faults.push(empty);
    const ledger = open();
    const service = serviceWith(ledger);
    await expect(service.submit(input)).rejects.toMatchObject({ code: "MH_091", outcomeUnknown: false, message: expect.stringMatching(/890,880 lamports.*Top it up/) as string });
    expect(fake.requests).toHaveLength(1);
    expect(waits).toEqual([]);
    expect((await ledger.batches())[0]?.status).toBe("create_rejected");
    expect((await service.submit(input)).status).toBe("awaiting_payment");
  });

  it("does the same for v1 prepare", async () => {
    fake.faults.push(empty);
    await expect(client().prepare("t-1", "prepare-0001")).rejects.toThrow("rewards wallet");
    expect(fake.requests).toHaveLength(1);
  });

  it.each([
    ["MH_091", 503],
    ["MH_012", 400],
  ])("keeps the ids held when %s follows a lost answer", async (code, status) => {
    fake.faults.push("drop_after_create", { status, code });
    const ledger = open();
    const service = serviceWith(ledger);
    await expect(service.submit(input)).rejects.toMatchObject({ code, outcomeUnknown: true, message: expect.stringContaining("resume this payout") as string });
    const [stuck] = await ledger.batches();
    expect(stuck?.status).toBe("create_unknown");
    expect((await service.resume(stuck!.batchRef)).transferId).toBe(fake.created[0]?.transferId);
    expect(fake.created).toHaveLength(1);
  });

  it("holds the ids again if a rejected payout turns out to have a transfer", async () => {
    const ledger = open();
    const service = serviceWith(ledger);
    const { batchRef, transferId } = await service.submit(input);
    await ledger.update(batchRef, (current) => ({ ...current, status: "create_rejected" }));
    expect((await service.refresh(transferId!))?.needsReview).toContain("Not created");
    expect(await ledger.heldIds(["dec-eng-01"])).toEqual(["dec-eng-01"]);
  });
});

describe("refresh", () => {
  const reads = (transferId: string) => fake.requests.filter((request) => request.method === "GET" && request.path.endsWith(transferId)).length;

  it("turns ten simultaneous webhooks for one transfer into one read", async () => {
    const service = serviceWith(open());
    const { transferId } = await service.submit(input);
    fake.set(transferId!, { status: "delivered", progress: paid(5) });
    const event = JSON.stringify({ transferId });
    const answers = await Promise.all(Array.from({ length: 10 }, () => handleWebhook(service, SECRET, event, signWebhook(event, SECRET))));
    expect(new Set(answers)).toEqual(new Set([200]));
    expect(reads(transferId!)).toBe(1);
  });

  it("reads once more for events that arrive during a read, so the last one is not lost", async () => {
    const service = serviceWith(open());
    const { transferId, batchRef } = await service.submit(input);
    fake.set(transferId!, { status: "in_transit" });
    const early = service.refresh(transferId!);
    const late = Array.from({ length: 5 }, () => service.refresh(transferId!));
    void early.then(() => { fake.set(transferId!, { status: "delivered", progress: paid(5) }); });
    expect((await early)?.status).toBe("in_transit");
    await Promise.all(late);
    expect(reads(transferId!)).toBe(2);
    await service.refresh(transferId!);
    expect(reads(transferId!)).toBe(3);
    expect((await open().get(batchRef))?.status).toBe("delivered");
  });

  it("does not mix transfers, and reads again after a failure", async () => {
    const service = serviceWith(open());
    const one = await service.submit(input);
    const other = serviceWith(new Ledger());
    const two = await other.submit({ ...input, hopCount: 4 });
    await Promise.all([service.refresh(one.transferId!), other.refresh(two.transferId!)]);
    expect([reads(one.transferId!), reads(two.transferId!)]).toEqual([1, 1]);

    fake.faults.push({ status: 400, code: "MH_012" });
    const failed = await Promise.allSettled([service.refresh(one.transferId!), service.refresh(one.transferId!)]);
    expect(failed.map((each) => each.status)).toEqual(["rejected", "rejected"]);
    expect((await service.refresh(one.transferId!))?.status).toBe("awaiting_payment");
  });

  it("never lowers the paid count, which would free the ids of a partly paid refund", async () => {
    const ledger = open();
    const service = serviceWith(ledger);
    const { transferId } = await service.submit(input);
    fake.set(transferId!, { status: "refunded", refundReason: "other", progress: paid(2) });
    await service.refresh(transferId!);
    fake.set(transferId!, { status: "in_transit", progress: paid(0) });
    expect(await service.refresh(transferId!)).toMatchObject({ status: "refunded", payouts: { paid: 2, total: 5 } });
    expect(await ledger.heldIds(["dec-eng-01"])).toEqual(["dec-eng-01"]);
  });
});

describe("MultiHopper client", () => {
  it("keeps test and live keys apart", () => {
    expect(() => new MultiHopperClient({ environment: "devnet", apiKey: "mh_live_x" })).toThrow("mh_test_");
    expect(() => new MultiHopperClient({ environment: "production", apiKey: "mh_test_x", allowLive: true })).toThrow("mh_live_");
    expect(() => new MultiHopperClient({ environment: "production", apiKey: "mh_live_x" })).toThrow("Live transfers are off");
    expect(() => new MultiHopperClient({ environment: "production", apiKey: "mh_live_x", allowLive: true, origin: fake.origin })).toThrow();
  });

  it("refuses to send a mutation without a valid Idempotency-Key", async () => {
    await expect(client().prepare("t-1", "short")).rejects.toThrow("Idempotency-Key");
    expect(fake.requests).toHaveLength(0);
  });

  it.each([
    ["MH_012", 400],
    ["MH_040", 409],
  ])("surfaces %s without retrying", async (code, status) => {
    fake.faults.push({ status, code });
    await expect(client().prepare("t-1", "prepare-0001")).rejects.toMatchObject({ code, status, requestId: "req_fake", outcomeUnknown: false });
    expect(fake.requests).toHaveLength(1);
  });

  it("retries MH_091 and waits as long as Retry-After asks", async () => {
    fake.faults.push({ status: 503, code: "MH_091" }, { status: 429, code: "MH_004", retryAfter: 7 });
    await client().getUsage();
    expect(waits).toEqual([500, 7000]);
  });

  it("waits as long as devnet asks when the time is only in the message", async () => {
    fake.faults.push({ status: 429, code: "MH_004", message: "Rate limit exceeded. Retry after 51s" });
    await client().getUsage();
    expect(waits).toEqual([51_000]);
  });

  it("reports an unknown path by its HTTP status and the server's own message", async () => {
    const lost = new MultiHopperClient({ environment: "devnet", apiKey: FAKE_KEY, origin: `${fake.origin}/old` });
    await expect(lost.getUsage()).rejects.toMatchObject({ code: "HTTP_404", reason: expect.stringContaining("not found") as string, requestId: null });
  });

  it("asks for the USDC of its own network", async () => {
    await serviceWith(open()).submit(input);
    expect(fake.created[0]?.tokenMint).toBe(DEVNET_USDC_MINT);
  });

  it("gets the first answer again for the same key, and the current status from a read", async () => {
    const service = serviceWith(open());
    const { transferId, request, idempotencyKey } = await service.submit(input);
    fake.set(transferId!, { status: "delivered", progress: paid(5) });
    expect(await client().create(request, idempotencyKey)).toMatchObject({ transferId, status: "awaiting_payment" });
    expect(await service.refresh(transferId!)).toMatchObject({ status: "delivered" });
    expect(fake.created).toHaveLength(1);
  });

  it.each<[string, Partial<TransferV2>]>([
    ["amount", { amount: "1" }],
    ["token", { tokenMint: USDC_MINT }],
  ])("stops at a different %s than it asked for, even when the transfer says delivered", async (_, change) => {
    const service = serviceWith(open());
    const { transferId } = await service.submit(input);
    fake.set(transferId!, { ...change, status: "delivered", progress: paid(5) });
    const after = await service.refresh(transferId!);
    expect(after).toMatchObject({ status: "awaiting_payment", needsReview: "MultiHopper returned a different amount or token than we asked for." });
    expect(ledgerVolume([toVolumeRecord({ ...after!, isTestMode: false })]).qualifyingRaw).toBe(0n);
  });

  it("does not reopen an expired payment request when the first answer comes back", async () => {
    const ledger = open();
    const service = serviceWith(ledger);
    const { batchRef, transferId, request, idempotencyKey } = await service.submit(input);
    // Devnet, 3 minutes after payBy: the read has no payment, the replay still offers the old one.
    fake.set(transferId!, { status: "payment_window_closed", payment: null });
    expect(await service.refresh(transferId!)).toMatchObject({ status: "payment_window_closed", needsReview: null });
    expect(await client().create(request, idempotencyKey)).toMatchObject({ status: "awaiting_payment" });
    expect(await service.resume(batchRef)).toMatchObject({ status: "payment_window_closed" });
    expect((await service.submit(input)).transferId).not.toBe(transferId);
  });

  it("leaves an open end of a usage range out of the address", async () => {
    await client().getUsage({ fromDate: undefined, toDate: undefined });
    await client().getUsage({ fromDate: "2026-12-01", toDate: undefined });
    await client().getUsage({ fromDate: "2026-12-01", toDate: "2026-12-31" });
    expect(fake.requests.map((request) => request.path)).toEqual([
      "/api/v1/usage", "/api/v1/usage?fromDate=2026-12-01", "/api/v1/usage?fromDate=2026-12-01&toDate=2026-12-31",
    ]);
  });

  it("uses the documented v1 paths for prepare and confirm", async () => {
    await client().prepare("t-1", "prepare-0001");
    await client().confirm("t-1", { keeperFundingSignature: "sig", routeInitSignatures: [] }, "confirm-0001");
    expect(fake.requests.map((request) => request.path)).toEqual(["/api/v1/transfers/t-1/prepare", "/api/v1/transfers/t-1/confirm-broadcast"]);
  });

  it("releases the ids after a clear rejection", async () => {
    fake.faults.push({ status: 400, code: "MH_012" });
    const service = serviceWith(open());
    await expect(service.submit(input)).rejects.toThrow("MH_012");
    expect((await service.submit(input)).status).toBe("awaiting_payment");
  });
});
