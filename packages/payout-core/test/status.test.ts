import { describe, expect, it } from "vitest";
import { type PayoutStatus, SAMPLE_CSV, describeStatus, isPaid, issueReceipt, parseBatch, receiptText, statusFromV1, statusFromV2, transition, verifyReceipt } from "../src/index.ts";

const row = parseBatch(SAMPLE_CSV).rows[0]!;
const at = "2026-12-23T01:00:00.000Z";
const notPaid: PayoutStatus[] = [
  "reserved", "create_unknown", "create_rejected", "awaiting_payment", "screening", "in_transit", "paying",
  "screening_refused", "refunded", "payment_window_closed", "failed", "closed_unverified",
];

describe("payout status", () => {
  it("treats only delivered as paid, in state, wording and colour", () => {
    expect(isPaid("delivered")).toBe(true);
    expect(describeStatus("delivered").tone).toBe("success");
    for (const status of notPaid) {
      expect(isPaid(status)).toBe(false);
      expect(describeStatus(status).tone).not.toBe("success");
      expect(describeStatus(status).label).not.toMatch(/completed|delivered|success/i);
    }
  });

  it("(c) a screening refusal can never become delivered", () => {
    const refused = statusFromV2("refunded", "screening_refused")!;
    expect(refused).toBe("screening_refused");
    for (const later of ["paying", "delivered"] as const) {
      expect(transition(refused, later).status).toBe("screening_refused");
    }
    expect(transition(refused, "delivered").conflict).toBe(true);
  });

  it("does not read the v2 word completed as success", () => {
    expect(statusFromV2("completed")).toBe("closed_unverified");
    expect(statusFromV2("delivered", null, { paid: 4, total: 5 })).toBe("closed_unverified");
    expect(statusFromV2("something_new")).toBeNull();
  });

  it("reads v1 completed as paid only when every destination is paid", () => {
    expect(statusFromV1("completed", ["paid", "paid"])).toBe("delivered");
    expect(statusFromV1("completed", ["paid", "pending"])).toBe("closed_unverified");
  });

  it("ignores late events that would move a payout backwards", () => {
    expect(transition("paying", "screening")).toEqual({ status: "paying", changed: false, conflict: false });
    expect(transition("delivered", "in_transit").status).toBe("delivered");
  });
});

describe("receipts", () => {
  it("stops matching when any field is edited", async () => {
    const receipt = await issueReceipt({ row, mode: "sample", status: "delivered", transferId: null, updatedAt: at });
    expect(await verifyReceipt(receipt)).toBe(true);
    expect(await verifyReceipt({ ...receipt, amountUsdc: "24,000.00" })).toBe(false);
    expect(await verifyReceipt({ ...receipt, mode: "production" })).toBe(false);
  });

  it("(c) never issues a payment receipt for an unpaid status", async () => {
    for (const status of notPaid) {
      const receipt = await issueReceipt({ row, mode: "devnet", status, transferId: null, updatedAt: at });
      expect(receipt.kind).toBe("status_notice");
    }
  });

  it("copies as text that names its network, and calls nothing unpaid a payment receipt", async () => {
    const text = async (mode: "sample" | "devnet" | "production", status: PayoutStatus) =>
      receiptText(await issueReceipt({ row, mode, status, transferId: "t-1", payoutSignature: "SigA", updatedAt: at }));
    const sample = await text("sample", "delivered");
    expect(sample).toMatch(/^QuietPay payment receipt \(sample, no money moved\)\n/);
    expect(sample).toContain(`Wallet: ${row.wallet}\n`);
    expect(sample).toMatch(/On-chain payment: none recorded\nReceipt code: QP-[0-9A-F-]{35}$/);
    expect(await text("devnet", "refunded")).toMatch(/^QuietPay payout notice \(devnet test, no real money\)\n/);
    expect(await text("production", "delivered")).toContain("On-chain payment: https://solscan.io/tx/SigA\n");
  });

  it("links a matched payout on the right network and never on an unpaid one", async () => {
    const issue = (mode: "sample" | "devnet" | "production", status: PayoutStatus = "delivered") =>
      issueReceipt({ row, mode, status, transferId: "t-1", payoutSignature: "SigA", updatedAt: at });
    expect(await issue("production")).toMatchObject({ payoutSignature: "SigA", payoutUrl: "https://solscan.io/tx/SigA" });
    expect(await issue("devnet")).toMatchObject({ payoutUrl: "https://solscan.io/tx/SigA?cluster=devnet" });
    expect(await issue("sample")).toMatchObject({ payoutUrl: null });
    expect(await issue("production", "refunded")).toMatchObject({ payoutSignature: null, payoutUrl: null });
    expect(await verifyReceipt({ ...(await issue("production")), payoutUrl: "https://solscan.io/tx/SigB" })).toBe(false);
  });

  it("shows one recipient nothing about the others", async () => {
    const receipt = JSON.stringify(await issueReceipt({ row, mode: "sample", status: "delivered", transferId: null, updatedAt: at }));
    for (const other of parseBatch(SAMPLE_CSV).rows.slice(1)) {
      expect(receipt).not.toContain(other.wallet);
      expect(receipt).not.toContain(other.name);
    }
    expect(receipt).not.toContain("4,415");
  });
});
