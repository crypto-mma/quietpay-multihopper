import { createHash } from "node:crypto";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { DEVNET_USDC_MINT } from "../src/index.ts";
import type { CreateTransferV2, EstimateRequest, TransferV2 } from "../src/server/client.ts";

/**
 * A local HTTP server that answers like MultiHopper's devnet did on 2026-12-24 (docs/MULTIHOPPER-API.md)
 * as far as the product relies on it. What happens after a payment follows the docs: none was made.
 * It moves no money; `make devnet-check` is what talks to the real service.
 */
export const FAKE_KEY = "mh_test_local_fake";

type Fault = "drop_after_create" | { status: number; code: string; message?: string; retryAfter?: number };

export interface FakeMultiHopper {
  origin: string;
  /** Every request that created a transfer. More than one per payout would be a double payment. */
  created: TransferV2[];
  requests: { method: string; path: string; idempotencyKey: string | undefined }[];
  faults: Fault[];
  /** What an estimate says about the network it ran on. */
  estimateIsTestMode: boolean;
  /** Adds transfers made by somebody else on the same account, newer than everything so far. */
  addOthers(count: number): void;
  set(transferId: string, change: Partial<TransferV2>): void;
  close(): Promise<void>;
}

/** What one screen cost on devnet: $0.04 at $145.38 per SOL, rounded up. */
const SCREEN_LAMPORTS = 275_147;

export async function startFakeMultiHopper(): Promise<FakeMultiHopper> {
  const transfers = new Map<string, TransferV2>();
  const replies = new Map<string, { hash: string; answer: TransferV2 }>();
  const created: TransferV2[] = [];
  const requests: FakeMultiHopper["requests"] = [];
  const faults: Fault[] = [];

  async function route(request: IncomingMessage, response: ServerResponse): Promise<void> {
    const path = request.url ?? "/";
    const key = request.headers["idempotency-key"] as string | undefined;
    let body = "";
    for await (const chunk of request) body += String(chunk);
    requests.push({ method: request.method ?? "", path, idempotencyKey: key });

    const send = (status: number, value: unknown, headers: Record<string, string> = {}) => {
      response.writeHead(status, { "content-type": "application/json", ...headers }).end(JSON.stringify(value));
    };
    const fail = (status: number, code: string, message: string, headers = {}) =>
      send(status, { error: { code, message, requestId: "req_fake" } }, headers);

    if (request.headers["x-api-key"] !== FAKE_KEY) return fail(401, "MH_001", "Invalid or missing API key");
    const fault = faults.shift();
    if (fault && fault !== "drop_after_create") {
      return fail(fault.status, fault.code, fault.message ?? "Injected fault", fault.retryAfter ? { "retry-after": String(fault.retryAfter) } : {});
    }

    if (request.method === "POST" && path === "/api/v2/solana/transfers") {
      if (!key || !/^[A-Za-z0-9._-]{8,64}$/.test(key)) return fail(400, "MH_070", "Idempotency-Key header missing or invalid");
      const hash = createHash("sha256").update(body).digest("hex");
      const earlier = replies.get(key);
      if (earlier && earlier.hash !== hash) return fail(409, "MH_071", "Idempotency-Key reused with different request body");
      if (earlier) return send(200, earlier.answer);

      const input = JSON.parse(body) as CreateTransferV2;
      const total = input.destinations.reduce((sum, each) => sum + BigInt(each.amount), 0n);
      if (total !== BigInt(input.amount)) return fail(400, "MH_122", `payouts sum to ${total}, the route carries ${input.amount}`);
      const fee = (total * 50n) / 10_000n;
      const wallets = new Set(input.destinations.map((each) => each.address));
      const screens = new Set([...wallets, input.payer, input.refundAddress]).size + input.hopCount;
      const hopFee = 2_000_000 * input.hopCount;
      const networkFee = 7_000 * (input.hopCount + input.destinations.length + 4) + 754_475 * wallets.size;
      const screeningFee = SCREEN_LAMPORTS * screens;
      const transferId = createHash("sha256").update(`${key}:${created.length}`).digest("hex");
      const transfer: TransferV2 = {
        transferId,
        referenceId: input.referenceId,
        status: "awaiting_payment",
        amount: input.amount,
        tokenMint: input.tokenMint,
        refundAddress: input.refundAddress,
        payer: input.payer,
        mode: "test",
        screening: { screens, feeLamports: String(screeningFee) },
        fees: {
          platformFee: fee.toString(),
          hopFeeLamports: String(hopFee),
          networkFeeLamports: String(networkFee),
          screeningFeeLamports: String(screeningFee),
          intermediateHops: input.hopCount,
        },
        createdAt: new Date().toISOString(),
        deadline: "2026-12-24T01:10:00.000Z",
        payment: {
          address: "Pay",
          tokenAccount: "PayTokenAccount",
          amount: (total + fee).toString(),
          solAmount: String(hopFee + networkFee + screeningFee),
          received: "0",
          payBy: "2026-12-23T01:30:00.000Z",
        },
      };
      transfers.set(transferId, transfer);
      replies.set(key, { hash, answer: transfer });
      created.push(transfer);
      if (fault === "drop_after_create") return void request.socket.destroy();
      return send(201, transfer);
    }

    if (request.method === "GET" && path.startsWith("/api/v2/solana/transfers?")) {
      // Every parameter except limit is ignored, so there is no way past the newest 100.
      const limit = Number(new URL(path, "http://fake").searchParams.get("limit") ?? 20);
      if (limit < 1) return fail(400, "BAD_REQUEST", "limit: Number must be greater than or equal to 1");
      if (limit > 100) return fail(400, "BAD_REQUEST", "limit: Number must be less than or equal to 100");
      return send(200, { transfers: [...transfers.values()].reverse().slice(0, limit) });
    }
    if (request.method === "GET" && path.startsWith("/api/v2/solana/transfers/")) {
      const transfer = transfers.get(path.split("/").at(-1) ?? "");
      return transfer ? send(200, transfer) : fail(404, "MH_121", "Settlement transfer not found");
    }
    if (request.method === "GET" && path.startsWith("/api/v1/usage")) {
      const done = [...transfers.values()].filter((each) => each.status === "delivered");
      const ours = done.reduce((sum, each) => sum + BigInt(each.fees.platformFee) / 2n, 0n);
      return send(200, {
        totalTransfers: transfers.size,
        completedTransfers: done.length,
        failedTransfers: 0,
        totalVolumeRaw: done.reduce((sum, each) => sum + BigInt(each.amount), 0n).toString(),
        totalFlatFeeEarned: 0,
        totalPayouts: done.length,
        tokenFeesEarned: [{ tokenMint: DEVNET_USDC_MINT, tokenDecimals: 6, amountRaw: ours.toString() }],
        isTestMode: true,
      });
    }
    if (request.method === "POST" && path === "/api/v1/transfers/estimate") {
      const input = JSON.parse(body) as EstimateRequest;
      const gross = BigInt(input.amountRaw);
      // The amount includes the 0.5% fee. The SOL figures are the devnet answer for 5 people.
      const delivered = (gross * 10_000n) / 10_050n;
      const fee = gross - delivered;
      return send(200, {
        isTestMode: fake.estimateIsTestMode,
        percentFeeBps: 50,
        integratorPercentShare: (fee / 2n).toString(),
        tokens: { amountRaw: input.amountRaw, feeRaw: fee.toString(), netDeliveredRaw: delivered.toString(), decimals: 6 },
        sol: { requiredSolUpFrontLamports: 64_720_582, refundableLamports: 22_701_200 },
      });
    }
    if (request.method === "POST" && path.startsWith("/api/v1/transfers/")) return send(200, { path, received: JSON.parse(body) as unknown });
    return send(404, { message: `Route ${request.method}:${path} not found`, error: "Not Found", statusCode: 404 });
  }

  const server = createServer((request, response) => void route(request, response));
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));

  const fake: FakeMultiHopper = {
    origin: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    created,
    requests,
    faults,
    estimateIsTestMode: true,
    addOthers(count) {
      const [template] = created;
      if (!template) throw new Error("Create a transfer first");
      for (let i = 0; i < count; i += 1) {
        const transferId = `other-${transfers.size}`;
        transfers.set(transferId, { ...template, transferId, referenceId: null });
      }
    },
    set(transferId, change) {
      const transfer = transfers.get(transferId);
      if (!transfer) throw new Error(`No fake transfer ${transferId}`);
      const next = { ...transfer, ...change };
      // As documented, payment details are only returned while the transfer waits for payment.
      if (next.status !== "awaiting_payment") delete next.payment;
      transfers.set(transferId, next);
    },
    close: () =>
      new Promise((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections();
      }),
  };
  return fake;
}

export function paid(count: number, total = 5): NonNullable<TransferV2["progress"]> {
  return { hops: { done: 3, total: 3 }, payouts: { paid: count, total } };
}
