import { describe, expect, it } from "vitest";
import { hopFeeLamports, previewFees } from "../src/index.ts";

describe("v2 fee preview", () => {
  it("matches the worked example in the MultiHopper pricing docs", () => {
    // 2 SOL at $60, three hops, one destination, two wallets screened.
    const preview = previewFees({ deliveredRaw: 120_000_000n, recipients: 1, hopCount: 3, solPriceCents: 6_000n });
    expect(preview.hopFeeLamports).toBe(622_222n);
    expect(preview.networkFeeLamports).toBe(49_000n);
    expect(preview.screeningLamports).toBe(1_333_334n);
    const percentInLamports = 10_000_000n;
    expect(2_000_000_000n + percentInLamports + preview.solLamports).toBe(2_012_004_556n);
  });

  it("adds 0.5% on top and gives the partner exactly half", () => {
    const preview = previewFees({ deliveredRaw: 4_415_000_000n, recipients: 5, hopCount: 3, solPriceCents: 6_000n });
    expect(preview.percentFeeRaw).toBe(22_075_000n);
    expect(preview.partnerShareRaw).toBe(11_037_500n);
    expect(preview.totalUsdcRaw).toBe(4_437_075_000n);
    expect(preview.screens).toBe(6);
    expect(preview.screeningCents).toBe(24n);
    expect(preview.intermediateHops).toBe(3);
    expect(preview.hopFeeLamports).toBe(6_000_000n);
  });

  it("charges no hop fee up to $50, then ramps to full at $500", () => {
    expect(hopFeeLamports(50_000_000n, 3)).toBe(0n);
    expect(hopFeeLamports(50_000_100n, 3)).toBeGreaterThan(0n);
    expect(hopFeeLamports(275_000_000n, 2)).toBe(2_000_000n);
    expect(hopFeeLamports(500_000_000n, 2)).toBe(4_000_000n);
    expect(hopFeeLamports(9_000_000_000n, 2)).toBe(4_000_000n);
  });

  // Recipients, hops, own refund wallet, then the screens and network lamports devnet quoted on 2026-12-24.
  it.each([
    [1, 1, false, 3, 796_475n],
    [1, 3, false, 5, 810_475n],
    [2, 3, false, 6, 1_571_950n],
    [2, 5, false, 8, 1_585_950n],
    [3, 3, false, 7, 2_333_425n],
    [21, 3, false, 25, 16_039_975n],
    [1, 3, true, 6, 810_475n],
  ])("reproduces the devnet quote for %i recipients over %i hops", (recipients, hopCount, ownRefund, screens, network) => {
    const preview = previewFees({
      deliveredRaw: 500_000_000n, recipients, hopCount, solPriceCents: 14_538n, newTokenAccounts: recipients, refundIsPayer: !ownRefund, rules: "devnet",
    });
    expect(preview).toMatchObject({ screens, networkFeeLamports: network, intermediateHops: hopCount });
  });

  it("skips screening for recipients paid in the last 48 hours and adds an outside refund wallet", () => {
    const base = { deliveredRaw: 100_000_000n, recipients: 5, hopCount: 3, solPriceCents: 6_000n };
    expect(previewFees({ ...base, recentlyPaid: 5 }).screens).toBe(1);
    expect(previewFees({ ...base, refundIsPayer: false }).screens).toBe(7);
  });
});
