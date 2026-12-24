import { describe, expect, it } from "vitest";
import { SAMPLE_CSV, SAMPLE_PAYER, USDC_MINT, decodeAddress, encodeAddress, isOnCurve, isPayableWallet, isPayerWallet, parseBatch } from "../src/index.ts";
import { associatedTokenAddress } from "../src/server/index.ts";

/** Produced with @solana/web3.js 1.x: getAssociatedTokenAddress equivalent, mainnet USDC. */
const TOKEN_ACCOUNTS: [string, string][] = [
  ["94vxGZM2o1upSNA8sF7APSHZha4jMY6DCsJGibhL34KV", "6AEW36CQmiUZ5xqk2GuekJWgVETpcqF17w1ycevkmiQc"],
  ["AvWW8ecSnWDAuE7T47yr4C2c8KEZPR1ojtQEUCzr5PpN", "F61BtgiayS5aczpzGA3xQHJHVh4HoJGAKTbMXddW94nd"],
  ["DBaF5RiKgr6fMySzHWYVvks2ERHbG2trwyK5Lpur1X8", "FehmFAqCWKJ1nD763iZUCPWoEpWBFjS7VXUNa79GXzEU"],
];

describe("addresses that must not receive a payout", () => {
  it.each([
    ["system program", "11111111111111111111111111111111"],
    ["Token program", "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA"],
    ["Token-2022 program", "TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb"],
    ["Associated Token Account program", "ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL"],
    ["USDC mint", USDC_MINT],
  ])("refuses the %s", (_, address) => {
    expect(isPayableWallet(address)).toBe(false);
    expect(isPayerWallet(address)).toBe(false);
  });

  it.each(TOKEN_ACCOUNTS)("accepts wallet %s and refuses its token account", (wallet, tokenAccount) => {
    expect(associatedTokenAddress(wallet, USDC_MINT)).toBe(tokenAccount);
    expect(isPayableWallet(wallet)).toBe(true);
    expect(isPayableWallet(tokenAccount)).toBe(false);
    // An off-curve address can still be a multisig that pays.
    expect(isPayerWallet(tokenAccount)).toBe(true);
  });

  it("explains a pasted token account in the file check", () => {
    const pasted = SAMPLE_CSV.replace(TOKEN_ACCOUNTS[1]![0], TOKEN_ACCOUNTS[1]![1]);
    expect(parseBatch(pasted).issues).toMatchObject([{ code: "bad_wallet", line: 4, message: expect.stringContaining("token account") as string }]);
  });
});

describe("Ed25519 curve check", () => {
  it("knows the edge cases of y", () => {
    const y = (value: number) => Uint8Array.of(value, ...new Uint8Array(31));
    expect(isOnCurve(y(1))).toBe(true); // the identity
    expect(isOnCurve(y(0))).toBe(true);
    expect(isOnCurve(y(2))).toBe(false);
    expect(isOnCurve(decodeAddress(SAMPLE_PAYER)!)).toBe(true);
  });

  it("writes back the address it read", () => {
    for (const address of [SAMPLE_PAYER, USDC_MINT, "11111111111111111111111111111111", TOKEN_ACCOUNTS[0]![1]]) {
      expect(encodeAddress(decodeAddress(address)!)).toBe(address);
    }
  });
});
