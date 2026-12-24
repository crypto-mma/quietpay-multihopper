import { describe, expect, it } from "vitest";
import { type ExclusionReason, SAMPLE_USAGE, type UsageSummary, type VolumeRecord, ledgerVolume, qualifyingVolumeRaw, reconcile } from "../src/index.ts";

const good: VolumeRecord = {
  transferRef: "t-1",
  chain: "solana",
  isTestMode: false,
  status: "delivered",
  principalRaw: 100_000_000_000n,
  collectedFeeRaw: 250_000_000n,
  circular: false,
  hasBusinessPurpose: true,
};
const usage = (amountRaw: string): UsageSummary => ({
  ...SAMPLE_USAGE,
  isTestMode: false,
  tokenFeesEarned: [{ ...SAMPLE_USAGE.tokenFeesEarned[0]!, amountRaw }],
});

describe("qualifying volume", () => {
  it("is collected fees / 0.0025: $250 kept by MultiHopper is $100,000", () => {
    expect(qualifyingVolumeRaw(250_000_000n)).toBe(100_000_000_000n);
    expect(ledgerVolume([good]).qualifyingRaw).toBe(100_000_000_000n);
  });

  it("does not double when the gross 0.5% fee is passed by mistake", () => {
    expect(ledgerVolume([{ ...good, collectedFeeRaw: 500_000_000n }]).qualifyingRaw).toBe(good.principalRaw);
  });

  it.each<[ExclusionReason, Partial<VolumeRecord>]>([
    ["test_mode", { isTestMode: true }],
    ["failed", { status: "failed" }],
    ["refunded", { status: "refunded" }],
    ["refunded", { status: "screening_refused" }],
    ["not_solana", { chain: "evm" }],
    ["free", { collectedFeeRaw: 0n }],
    ["not_delivered", { status: "paying" }],
    ["not_delivered", { status: "closed_unverified" }],
    ["circular", { circular: true }],
    ["no_business_purpose", { hasBusinessPurpose: false }],
  ])("(d) counts $0 for %s", (reason, change) => {
    const result = ledgerVolume([{ ...good, ...change }]);
    expect(result).toEqual({ qualifyingRaw: 0n, countedTransfers: 0, excluded: [{ transferRef: "t-1", reason }] });
  });

  it("(d) keeps excluded transfers out of a mixed total", () => {
    const mixed = [good, { ...good, isTestMode: true }, { ...good, chain: "evm" as const }, { ...good, status: "refunded" as const }];
    expect(ledgerVolume(mixed).qualifyingRaw).toBe(100_000_000_000n);
  });
});

describe("ledger against GET /usage", () => {
  const ledger = ledgerVolume([good]);

  it("agrees without a warning", () => {
    expect(reconcile(ledger, usage("250000000"))).toMatchObject({ state: "match", adoptedRaw: 100_000_000_000n, warnings: [] });
  });

  it.each([
    ["usage is lower", "200000000", 80_000_000_000n],
    ["the ledger is lower", "300000000", 100_000_000_000n],
  ])("takes the smaller figure and warns when %s", (_, amountRaw, adopted) => {
    const result = reconcile(ledger, usage(amountRaw));
    expect(result.state).toBe("mismatch");
    expect(result.adoptedRaw).toBe(adopted);
    expect(result.warnings).toHaveLength(1);
  });

  it("claims nothing from a test key or without usage", () => {
    expect(reconcile(ledger, SAMPLE_USAGE).adoptedRaw).toBe(0n);
    expect(reconcile(ledger, null)).toMatchObject({ state: "usage_missing", adoptedRaw: 0n });
  });
});
