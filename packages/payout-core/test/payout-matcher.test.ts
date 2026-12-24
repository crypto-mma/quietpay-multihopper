import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { DEVNET_USDC_MINT, SAMPLE_CSV, SAMPLE_PAYER, parseBatch, verifyReceipt } from "../src/index.ts";
import {
  type BatchStore, Ledger, MultiHopperClient, OnchainPayoutMatcher, type ParsedTransaction, PayoutService, type SignatureInfo, SolanaRpc, associatedTokenAddress,
} from "../src/server/index.ts";
import { FAKE_KEY, type FakeMultiHopper, paid, startFakeMultiHopper } from "./fake-multihopper.ts";

const [row] = parseBatch(SAMPLE_CSV).rows;
const wallet = row!.wallet;
const account = associatedTokenAddress(wallet, DEVNET_USDC_MINT);
const T0 = Date.parse("2026-12-23T01:00:00.000Z");
const minute = 60_000;
const expected = { wallet, mint: DEVNET_USDC_MINT, amountRaw: 2_400_000_000n, from: iso(0), to: iso(30) };

function iso(minutes: number): string {
  return new Date(T0 + minutes * minute).toISOString();
}

interface Chain {
  url: string;
  calls: { method: string; params: [string, Record<string, unknown>] }[];
  /** Answers with these HTTP statuses first. */
  failures: number[];
  /** Adds a transaction that credits a token account. Newest last. */
  pay(signature: string, change?: Partial<Payment>): void;
  close(): Promise<void>;
}
interface Payment {
  account: string;
  mint: string;
  amount: bigint;
  /** Balance before the payment. Undefined when the payment opened the account. */
  before: bigint | undefined;
  minutes: number | null;
  err: unknown;
}

/** A local JSON-RPC server with the two methods the matcher uses. */
async function startChain(): Promise<Chain> {
  const payments: (Payment & { signature: string })[] = [];
  const calls: Chain["calls"] = [];
  const failures: number[] = [];

  function answer(method: string, [key, config]: [string, Record<string, unknown>]): SignatureInfo[] | ParsedTransaction | null {
    if (method === "getSignaturesForAddress") {
      const own = payments.filter((each) => each.account === key).reverse();
      const start = config.before ? own.findIndex((each) => each.signature === config.before) + 1 : 0;
      return own.slice(start, start + Number(config.limit)).map(({ signature, err, minutes }) => ({ signature, err, blockTime: seconds(minutes) }));
    }
    const found = payments.find((each) => each.signature === key);
    if (!found) return null;
    const balance = (amount: bigint) => [{ accountIndex: 1, mint: found.mint, uiTokenAmount: { amount: amount.toString() } }];
    return {
      blockTime: seconds(found.minutes),
      meta: {
        err: found.err,
        preTokenBalances: found.before === undefined ? [] : balance(found.before),
        postTokenBalances: balance((found.before ?? 0n) + found.amount),
      },
      transaction: { message: { accountKeys: [{ pubkey: SAMPLE_PAYER }, { pubkey: found.account }] } },
    };
  }

  const server = createServer((request, response) => {
    let body = "";
    request.on("data", (chunk) => (body += String(chunk)));
    request.on("end", () => {
      const { method, params } = JSON.parse(body) as Chain["calls"][number];
      calls.push({ method, params });
      response.writeHead(failures.shift() ?? 200, { "content-type": "application/json" });
      response.end(JSON.stringify({ jsonrpc: "2.0", id: 1, result: answer(method, params) }));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return {
    url: `http://127.0.0.1:${(server.address() as AddressInfo).port}/?api-key=rpc-secret`,
    calls,
    failures,
    pay: (signature, change) =>
      void payments.push({ signature, account, mint: DEVNET_USDC_MINT, amount: 2_400_000_000n, before: 5n, minutes: 10, err: null, ...change }),
    close: () =>
      new Promise((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections();
      }),
  };
}

const seconds = (minutes: number | null) => (minutes === null ? null : (T0 + minutes * minute) / 1000);

let chain: Chain;
let waits: number[];
const rpc = () => new SolanaRpc({ url: chain.url, sleep: (ms) => Promise.resolve(void waits.push(ms)) });
const find = (used: string[] = []) => new OnchainPayoutMatcher(rpc()).find(expected, new Set(used));

beforeEach(async () => {
  chain = await startChain();
  waits = [];
});
afterEach(() => chain.close());

describe("matching a payout on chain", () => {
  it("finds the finalized transaction that paid the exact amount in time", async () => {
    chain.pay("Match");
    expect(await find()).toBe("Match");
    expect(chain.calls.map((call) => [call.method, call.params[0], call.params[1].commitment])).toEqual([
      ["getSignaturesForAddress", account, "finalized"],
      ["getTransaction", "Match", "finalized"],
    ]);
    expect(chain.calls[1]?.params[1]).toMatchObject({ encoding: "jsonParsed", maxSupportedTransactionVersion: 0 });
  });

  it("counts a payout that opened the recipient's USDC account", async () => {
    chain.pay("First", { before: undefined });
    expect(await find()).toBe("First");
  });

  it.each<[string, Partial<Payment>]>([
    ["a smaller amount", { amount: 2_399_999_999n }],
    ["a larger amount", { amount: 2_400_000_001n }],
    ["money leaving the wallet", { amount: -2_400_000_000n, before: 2_400_000_000n }],
    ["another token", { mint: SAMPLE_PAYER }],
    ["a failed transaction", { err: { InstructionError: [0, "Custom"] } }],
    ["a payment before the payout started", { minutes: -1 }],
    ["a payment after it closed", { minutes: 31 }],
    ["a transaction without a time", { minutes: null }],
  ])("does not accept %s", async (_, change) => {
    chain.pay("Other", change);
    expect(await find()).toBeNull();
  });

  it("fills in nothing when two transactions fit, unless one belongs to another payout", async () => {
    chain.pay("One", { minutes: 8 });
    chain.pay("Two", { minutes: 9 });
    expect(await find()).toBeNull();
    expect(await find(["One"])).toBe("Two");
  });

  it("pages back through a busy wallet and stops at the start of the window", async () => {
    for (let i = 0; i < 1500; i += 1) chain.pay(`Before-${i}`, { minutes: -5 });
    chain.pay("Match", { minutes: 1 });
    for (let i = 0; i < 1000; i += 1) chain.pay(`After-${i}`, { minutes: 40 });
    expect(await find()).toBe("Match");
    const pages = chain.calls.filter((call) => call.method === "getSignaturesForAddress");
    expect(pages.map((call) => call.params[1].before)).toEqual([undefined, "After-0"]);
  });

  it("waits out a rate limit, gives up on a bad key and never prints the endpoint", async () => {
    chain.pay("Match");
    chain.failures.push(429, 503);
    expect(await find()).toBe("Match");
    expect(waits).toEqual([500, 1000]);

    chain.failures.push(401);
    const error = await find().catch((reason: unknown) => String(reason));
    expect(error).toBe("Error: Solana RPC getSignaturesForAddress failed: HTTP 401");
    expect(error).not.toContain("rpc-secret");
  });
});

describe("receipts with a matched payout", () => {
  let fake: FakeMultiHopper;
  beforeEach(async () => void (fake = await startFakeMultiHopper()));
  afterEach(() => fake.close());

  const start = (ledger: BatchStore) => {
    const client = new MultiHopperClient({ environment: "devnet", apiKey: FAKE_KEY, origin: fake.origin });
    return new PayoutService({ client, ledger, matcher: new OnchainPayoutMatcher(rpc()), now: () => new Date(T0) });
  };

  it("fills in the signature and Solscan link of each delivered payout it can match", async () => {
    const service = start(new Ledger());
    const { batchRef, transferId } = await service.submit({ csv: SAMPLE_CSV, payer: SAMPLE_PAYER });
    chain.pay("Match", { minutes: 1 });

    await service.matchPayouts(batchRef);
    expect(chain.calls, "an unpaid payout is not searched").toEqual([]);

    fake.set(transferId!, { status: "delivered", progress: paid(5) });
    await service.refresh(transferId!);
    expect((await service.matchPayouts(batchRef)).payoutSignatures).toEqual({ "dec-eng-01": "Match" });

    const [matched, unmatched] = await service.receipts(batchRef);
    expect(matched).toMatchObject({ kind: "payment_receipt", mode: "devnet", payoutSignature: "Match", payoutUrl: "https://solscan.io/tx/Match?cluster=devnet" });
    expect(await verifyReceipt(matched!)).toBe(true);
    expect(unmatched).toMatchObject({ externalId: "dec-design-02", payoutSignature: null, payoutUrl: null });

    const before = chain.calls.length;
    await service.matchPayouts(batchRef);
    expect(chain.calls.slice(before).some((call) => call.params[0] === account), "a matched payout is not searched again").toBe(false);
  });

  it("does not use one transaction for two payouts to the same person", async () => {
    const service = start(new Ledger());
    chain.pay("Match", { minutes: 1 });
    const refs: string[] = [];
    for (const suffix of ["", "-b"]) {
      const csv = SAMPLE_CSV.replace(/^(\w+-[\w-]+),/gm, `$1${suffix},`);
      const { batchRef, transferId } = await service.submit({ csv, payer: SAMPLE_PAYER });
      fake.set(transferId!, { status: "delivered", progress: paid(5) });
      await service.refresh(transferId!);
      refs.push(batchRef);
    }
    expect((await service.matchPayouts(refs[0]!)).payoutSignatures).toEqual({ "dec-eng-01": "Match" });
    expect((await service.matchPayouts(refs[1]!)).payoutSignatures).toEqual({});
  });

  it("says so when no RPC endpoint is configured", async () => {
    const client = new MultiHopperClient({ environment: "devnet", apiKey: FAKE_KEY, origin: fake.origin });
    await expect(new PayoutService({ client, ledger: new Ledger() }).matchPayouts("qp-1")).rejects.toThrow("RPC endpoint");
  });
});
