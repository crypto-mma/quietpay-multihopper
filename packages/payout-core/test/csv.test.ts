import { describe, expect, it } from "vitest";
import { type IssueCode, SAMPLE_CSV, SAMPLE_PAYER, USDC_MINT, formatUsdc, isPayableWallet, isSolanaAddress, parseBatch, parseUsdc } from "../src/index.ts";

const HEADER = "external_id,name,purpose,wallet,amount_usdc";
const WALLETS = SAMPLE_CSV.trim().split("\n").slice(1).map((line) => line.split(",")[3] ?? "");
const [A = "", B = ""] = WALLETS;
const codes = (...lines: string[]): IssueCode[] => parseBatch([HEADER, ...lines].join("\n")).issues.map((issue) => issue.code);

/** Distinct wallets: vary two digits in the middle of a real one and keep those on the curve. */
function wallets(count: number): string[] {
  const digits = "123456789ABCDEFGHJKLMNPQRSTUVWXYZ";
  const near = Array.from(digits).flatMap((x) => Array.from(digits, (y) => `${A.slice(0, 20)}${x}${y}${A.slice(22)}`));
  return near.filter(isPayableWallet).slice(0, count);
}

describe("USDC amounts", () => {
  it.each([
    ["2400", 2_400_000_000n],
    ["2,400.50", 2_400_500_000n],
    ["0.000001", 1n],
  ])("reads %s exactly", (text, raw) => expect(parseUsdc(text)).toBe(raw));

  it.each(["1,50", "1e3", "-5", "0.0000001", "", "$5", "1.2.3", "24,00"])("refuses to guess at %j", (text) =>
    expect(parseUsdc(text)).toBeNull(),
  );

  it("never rounds when it prints", () => {
    expect(formatUsdc(4_437_075_000n)).toBe("4,437.075");
    expect(formatUsdc(45_000_000n)).toBe("45.00");
  });
});

describe("Solana addresses", () => {
  it("accepts 32-byte base58 only", () => {
    expect(isSolanaAddress(SAMPLE_PAYER)).toBe(true);
    expect(isSolanaAddress("11111111111111111111111111111111")).toBe(true);
    expect(isSolanaAddress(SAMPLE_PAYER.slice(0, -2))).toBe(false);
    expect(isSolanaAddress(SAMPLE_PAYER.replace("9", "0"))).toBe(false);
    expect(isSolanaAddress("0x52908400098527886E0F7030069857D2E4169EE7")).toBe(false);
  });
});

describe("payout file", () => {
  it("reads the five-person sample", () => {
    const batch = parseBatch(SAMPLE_CSV);
    expect(batch.issues).toEqual([]);
    expect(batch.rows).toHaveLength(5);
    expect(formatUsdc(batch.totalRaw)).toBe("4,415.00");
  });

  it("accepts a spreadsheet export with a BOM, CRLF, quotes and reordered columns", () => {
    const batch = parseBatch(`\uFEFFwallet,amount_usdc,name,purpose,external_id\r\n${A},"1,200.00","Kim, ""Ace""",Audit prep,inv-1\r\n`);
    expect(batch.ok).toBe(true);
    expect(batch.rows[0]).toEqual({ externalId: "inv-1", name: 'Kim, "Ace"', purpose: "Audit prep", wallet: A, amountRaw: 1_200_000_000n });
  });

  it("blocks a repeated external_id and names both lines", () => {
    const batch = parseBatch([HEADER, `pay-1,Ann,Work,${A},10`, `pay-1,Bob,Work,${B},10`].join("\n"));
    expect(batch.ok).toBe(false);
    expect(batch.issues).toEqual([{ code: "duplicate_external_id", line: 3, message: "pay-1 is already on line 2." }]);
  });

  it("blocks an external_id that the ledger already holds", () => {
    const batch = parseBatch([HEADER, `pay-1,Ann,Work,${A},10`].join("\n"), undefined, (id) => id === "pay-1");
    expect(batch.issues.map((issue) => issue.code)).toEqual(["already_paid"]);
  });

  it("allows 20 recipients and refuses 21", () => {
    const lines = wallets(21).map((wallet, i) => `p-${i},N${i},Work,${wallet},1`);
    expect(codes(...lines.slice(0, 20))).toEqual([]);
    expect(codes(...lines)).toEqual(["too_many_recipients"]);
  });

  it("enforces the per-person and total limits at the boundary", () => {
    const [a, b, c, d, e, f] = wallets(6);
    expect(codes(`p-1,N,Work,${a},10000`)).toEqual([]);
    expect(codes(`p-1,N,Work,${a},10000.000001`)).toEqual(["over_payout_limit"]);
    const five = [a, b, c, d, e].map((wallet, i) => `p-${i},N,Work,${wallet},10000`);
    expect(codes(...five)).toEqual([]);
    expect(codes(...five, `p-9,N,Work,${f},0.01`)).toEqual(["over_batch_limit"]);
  });

  it.each<[IssueCode, string]>([
    ["bad_wallet", "p-1,Ann,Work,not-a-wallet,10"],
    ["bad_wallet", `p-1,Ann,Work,${USDC_MINT},10`],
    ["bad_amount", `p-1,Ann,Work,${A},0`],
    ["bad_external_id", `pay 1,Ann,Work,${A},10`],
    ["missing_value", `p-1,Ann,,${A},10`],
    ["malformed_csv", `p-1,Ann,Work,${A},1,200`],
  ])("reports %s", (code, line) => expect(codes(line)).toEqual([code]));

  it("takes a name of 80 and a purpose of 120 characters, and reports one more of either once per line", () => {
    const line = (name: number, purpose: number) => `p-1,${"N".repeat(name)},${"W".repeat(purpose)},${A},10`;
    expect(codes(line(80, 120))).toEqual([]);
    expect(codes(line(81, 120))).toEqual(["too_long"]);
    expect(codes(line(80, 121))).toEqual(["too_long"]);
    expect(parseBatch([HEADER, line(81, 121)].join("\n")).issues).toEqual([
      { code: "too_long", line: 2, message: "Shorten name to 80 and purpose to 120 characters." },
    ]);
  });

  it("reports a repeated wallet, a missing column, an open quote and an empty file", () => {
    expect(codes(`p-1,Ann,Work,${A},10`, `p-2,Ann,Work,${A},10`)).toEqual(["duplicate_wallet"]);
    expect(parseBatch(`external_id,name\n1,a`).issues[0]?.code).toBe("missing_column");
    expect(parseBatch(`${HEADER}\n"p-1,Ann`).issues[0]?.code).toBe("malformed_csv");
    expect(parseBatch(HEADER).issues[0]?.code).toBe("empty_file");
  });
});
