import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DEVNET_USDC_MINT, SAMPLE_CSV, SAMPLE_PAYER, USDC_MINT, parseBatch, type HostedQuote } from "../src/index.ts";
import {
  MultiHopperClient,
  MultiHopperError,
  configResponse,
  createPayoutResponse,
  getPayoutResponse,
  hostedClient,
  hostedCluster,
  hostedConfig,
  quoteResponse,
  signWebhook,
  webhookResponse,
} from "../src/server/index.ts";
import { FAKE_KEY, type FakeMultiHopper, startFakeMultiHopper } from "./fake-multihopper.ts";

const SECRET = "whsec_local_test";
const LIVE_FAKE_KEY = "mh_live_local_fake";
const BLOCKHASH = "41QEAxCXDR2Pds5MxYk18raMPhUS5tbPezDtbB99GGSx";
const OWN_WALLET = "FCqVSjGESE8BWF2wyzReuyjffycGWHEfkBrhKib6F1Wt";
const env = { MULTIHOPPER_BASE_URL: "https://devnet.multihopper.com", MULTIHOPPER_API_KEY: FAKE_KEY, MULTIHOPPER_WEBHOOK_SECRET: SECRET };
const mainnetEnv = {
  MULTIHOPPER_CLUSTER: "mainnet-beta",
  MULTIHOPPER_ALLOW_LIVE: "true",
  MULTIHOPPER_BASE_URL: "https://multihopper.com",
  MULTIHOPPER_API_KEY: LIVE_FAKE_KEY,
  MULTIHOPPER_WEBHOOK_SECRET: SECRET,
  MULTIHOPPER_OWN_WALLETS: OWN_WALLET,
};
let fake: FakeMultiHopper;
let logs: string[];

beforeEach(async () => {
  fake = await startFakeMultiHopper();
  logs = [];
  const record = (line: string) => void logs.push(line);
  vi.spyOn(console, "log").mockImplementation(record);
  vi.spyOn(console, "error").mockImplementation(record);
});
afterEach(async () => {
  vi.restoreAllMocks();
  await fake.close();
});

const client = () => new MultiHopperClient({ environment: "devnet", apiKey: FAKE_KEY, origin: fake.origin, sleep: () => Promise.resolve() });
const quote = (query: string) => quoteResponse(new Request(`https://preview.invalid/api/quote?${query}`), client);

describe("hosted cluster config", () => {
  it("defaults to devnet and rejects unknown clusters", () => {
    expect(hostedCluster({})).toBe("devnet");
    expect(hostedCluster({ MULTIHOPPER_CLUSTER: "devnet" })).toBe("devnet");
    expect(hostedCluster({ MULTIHOPPER_CLUSTER: "mainnet-beta" })).toBe("mainnet-beta");
    expect(() => hostedCluster({ MULTIHOPPER_CLUSTER: "testnet" })).toThrow("MULTIHOPPER_CLUSTER");
  });

  it("reports non-secret config for devnet and mainnet-beta", async () => {
    expect(hostedConfig(env)).toEqual({
      cluster: "devnet",
      liveEnabled: false,
      usdcMint: DEVNET_USDC_MINT,
      webhookPath: "/api/webhook",
    });
    expect(hostedConfig(mainnetEnv)).toEqual({
      cluster: "mainnet-beta",
      liveEnabled: true,
      usdcMint: USDC_MINT,
      webhookPath: "/api/webhooks/multihopper",
    });
    // Missing ALLOW_LIVE disables live mode even if cluster is mainnet-beta.
    expect(hostedConfig({ ...mainnetEnv, MULTIHOPPER_ALLOW_LIVE: "false" }).liveEnabled).toBe(false);
    const res = configResponse(mainnetEnv);
    expect(res.status).toBe(200);
    const text = await res.text();
    expect(text).not.toMatch(/mh_live_|whsec_/);
    expect(configResponse({ MULTIHOPPER_CLUSTER: "bad" }).status).toBe(500);
  });

  it("enforces mainnet safety interlocks in hostedClient", () => {
    expect(() => hostedClient({ ...mainnetEnv, MULTIHOPPER_ALLOW_LIVE: undefined })).toThrow("MULTIHOPPER_ALLOW_LIVE");
    expect(() => hostedClient({ ...mainnetEnv, MULTIHOPPER_BASE_URL: "https://devnet.multihopper.com" })).toThrow("mainnet");
    expect(() => hostedClient({ ...mainnetEnv, MULTIHOPPER_API_KEY: FAKE_KEY })).toThrow("mh_live_");
    const live = hostedClient(mainnetEnv);
    expect(live.environment).toBe("production");
    expect(live.isTestMode).toBe(false);
  });
});

describe("hosted quote", () => {
  it("asks for the amount plus 0.5%, so the total people receive stays whole", async () => {
    const response = await quote("amount=4415000000&people=5");
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({
      network: "devnet", people: 5, deliveredRaw: "4415000000", feeRaw: "22075000", partnerShareRaw: "11037500", payerSendsRaw: "4437075000",
    } satisfies Partial<HostedQuote>);
    expect(fake.created).toHaveLength(0);
  });

  it("returns a mainnet-beta quote using mainnet USDC and refuses test-mode answers", async () => {
    let seenMint = "";
    const prodClient = {
      environment: "production",
      estimate: (body: { tokenMint: string; amountRaw: string }) => {
        seenMint = body.tokenMint;
        return Promise.resolve({
          isTestMode: false,
          integratorPercentShare: "11037500",
          tokens: { amountRaw: "4437075000", feeRaw: "22075000", netDeliveredRaw: "4415000000" },
          sol: { requiredSolUpFrontLamports: 82_720_582, refundableLamports: 22_701_200 },
        });
      },
    } as unknown as MultiHopperClient;

    const ok = await quoteResponse(new Request("https://preview.invalid/api/quote?amount=4415000000&people=5"), () => prodClient);
    expect(ok.status).toBe(200);
    expect(seenMint).toBe(USDC_MINT);
    expect(await ok.json()).toMatchObject({ network: "mainnet-beta", payerSendsRaw: "4437075000", solUpFrontLamports: "82720582" });

    const badClient = {
      environment: "production",
      estimate: () =>
        Promise.resolve({
          isTestMode: true,
          integratorPercentShare: "11037500",
          tokens: { amountRaw: "4437075000", feeRaw: "22075000", netDeliveredRaw: "4415000000" },
          sol: { requiredSolUpFrontLamports: 82_720_582, refundableLamports: 22_701_200 },
        }),
    } as unknown as MultiHopperClient;
    const rejected = await quoteResponse(new Request("https://preview.invalid/api/quote?amount=4415000000&people=5"), () => badClient);
    expect(rejected.status).toBe(502);
  });

  it.each(["", "amount=0&people=1", "amount=-5&people=1", "amount=1e9&people=1", "amount=50000000001&people=1", "amount=5&people=0", "amount=5&people=21", "amount=5&people=1.5", "amount=5"])(
    "refuses %j without calling MultiHopper",
    async (query) => {
      expect((await quote(query)).status).toBe(400);
      expect(fake.requests).toHaveLength(0);
    },
  );

  it.each([
    [429, "MH_004", 429],
    [503, "MH_091", 502],
    [401, "MH_001", 502],
  ])("answers a %i %s from MultiHopper with %i, no detail and no caching", async (status, code, expected) => {
    fake.faults.push(...Array.from({ length: 3 }, () => ({ status, code, message: `detail about ${FAKE_KEY}` })));
    const response = await quote("amount=5000000&people=1");
    expect(response.status).toBe(expected);
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect((await response.text()) + logs.join()).not.toMatch(/detail|mh_test_/);
  });

  it("refuses an answer that is not from the test network, and shows none of its figures", async () => {
    fake.estimateIsTestMode = false;
    const response = await quote("amount=4415000000&people=5");
    expect(response.status).toBe(502);
    expect(await response.text()).not.toMatch(/4437075000|22075000/);
  });

  it.each([undefined, "https://multihopper.com", "https://devnet.multihopper.com.evil.invalid"])("refuses the base URL %j", (url) => {
    expect(() => hostedClient({ ...env, MULTIHOPPER_BASE_URL: url })).toThrow("devnet");
  });
});

describe("hosted webhook", () => {
  const body = JSON.stringify({ event: "solana_transfer.paid", transferId: "abc", data: { wallet: "PrivateWallet" } });
  const post = (signature?: string, settings: Record<string, string | undefined> = env, header = "x-mh-signature") =>
    webhookResponse(
      new Request("https://preview.invalid/api/webhook", { method: "POST", body, headers: signature ? { [header]: signature } : {} }),
      settings,
    );

  it("answers 401 without a valid signature, and also when no secret is set", async () => {
    expect((await post()).status).toBe(401);
    expect((await post(signWebhook(body, "whsec_wrong"))).status).toBe(401);
    expect((await post(signWebhook(body, ""), { ...env, MULTIHOPPER_WEBHOOK_SECRET: undefined })).status).toBe(401);
  });

  it("also reads the signature header named in the docs", async () => {
    expect((await post(signWebhook(body, SECRET), env, "x-multihopper-signature")).status).toBe(200);
    expect((await post(signWebhook(body, "whsec_wrong"), env, "x-multihopper-signature")).status).toBe(401);
  });

  it("verifies signed webhooks identically in mainnet-beta mode on /api/webhooks/multihopper", async () => {
    const req = new Request("https://preview.invalid/api/webhooks/multihopper", {
      method: "POST",
      body,
      headers: { "x-mh-event": "solana_transfer.paid", "x-mh-signature": signWebhook(body, SECRET) },
    });
    expect((await webhookResponse(req, mainnetEnv)).status).toBe(200);
    expect((await post(signWebhook(body, "wrong"), mainnetEnv)).status).toBe(401);
  });

  it("accepts the number devnet sends as a v1 transfer id", async () => {
    const event = JSON.stringify({ transferId: 2128, externalId: "x", status: "quote" });
    const request = new Request("https://preview.invalid/api/webhook", {
      method: "POST",
      body: event,
      headers: { "x-mh-event": "transfer.quote_created", "x-mh-signature": signWebhook(event, SECRET) },
    });
    expect((await webhookResponse(request, env)).status).toBe(200);
    expect(logs.join()).toContain("webhook 200 transfer.quote_created");
  });

  it("accepts a signed event and logs its fields without their values", async () => {
    expect((await post(signWebhook(body, SECRET))).status).toBe(200);
    expect(logs.join()).toContain('"wallet":"string"');
    expect(logs.join()).not.toContain("PrivateWallet");
  });
});

describe("hosted mainnet payouts", () => {
  const sample = parseBatch(SAMPLE_CSV);
  const destinations = sample.rows.map((row) => ({ address: row.wallet, amount: row.amountRaw.toString() }));
  const validPayload = {
    payer: SAMPLE_PAYER,
    hopCount: 3,
    idempotencyKey: "qp-mainnet-test-01",
    destinations,
  };

  it("refuses create and status calls unless mainnet-beta live mode is enabled", async () => {
    const req = new Request("https://preview.invalid/api/payouts", { method: "POST", body: JSON.stringify(validPayload) });
    expect((await createPayoutResponse(req, env)).status).toBe(403);
    expect((await getPayoutResponse(new Request("https://preview.invalid/api/payouts?blockhash=1"), env)).status).toBe(403);
  });

  it("blocks self-dealing against payer, refundAddress and MULTIHOPPER_OWN_WALLETS before calling MultiHopper", async () => {
    let called = false;
    const stubClient = {
      environment: "production",
      create: () => {
        called = true;
        return Promise.reject(new Error("should not call"));
      },
    } as unknown as MultiHopperClient;

    const toPayer = await createPayoutResponse(
      new Request("https://preview.invalid/api/payouts", {
        method: "POST",
        body: JSON.stringify({ ...validPayload, destinations: [{ address: SAMPLE_PAYER, amount: "1000000" }] }),
      }),
      mainnetEnv,
      { client: () => stubClient },
    );
    expect(toPayer.status).toBe(400);
    expect(await toPayer.text()).toContain("Self-dealing blocked");

    const toOwn = await createPayoutResponse(
      new Request("https://preview.invalid/api/payouts", {
        method: "POST",
        body: JSON.stringify({ ...validPayload, destinations: [{ address: OWN_WALLET, amount: "1000000" }] }),
      }),
      mainnetEnv,
      { client: () => stubClient },
    );
    expect(toOwn.status).toBe(400);
    expect(await toOwn.text()).toContain("Self-dealing blocked");
    expect(called).toBe(false);
  });

  it("creates a mainnet deposit request with mainnet USDC mint and returns a recent blockhash", async () => {
    let capturedBody: Record<string, unknown> | null = null;
    const stubClient = {
      environment: "production",
      create: (body: Record<string, unknown>) => {
        capturedBody = body;
        return Promise.resolve({
          transferId: "a".repeat(64),
          referenceId: "qp-mainnet-test-01",
          status: "awaiting_payment",
          amount: "4415000000",
          tokenMint: USDC_MINT,
          refundAddress: SAMPLE_PAYER,
          payer: SAMPLE_PAYER,
          fees: {
            platformFee: "22075000",
            hopFeeLamports: "6000000",
            networkFeeLamports: "3856375",
            screeningFeeLamports: "2476323",
            intermediateHops: 3,
          },
          payment: {
            address: "9xQeWvG816bUx9EPjHmaT23yvVM2ZWbrrpZb9PusVFin",
            amount: "4437075000",
            solAmount: "12332698",
            received: "0",
            payBy: "2026-12-25T13:00:00.000Z",
          },
        });
      },
    } as unknown as MultiHopperClient;

    const response = await createPayoutResponse(
      new Request("https://preview.invalid/api/payouts", { method: "POST", body: JSON.stringify(validPayload) }),
      mainnetEnv,
      {
        client: () => stubClient,
        blockhash: () => Promise.resolve({ blockhash: BLOCKHASH, lastValidBlockHeight: 463_795_045 }),
      },
    );
    expect(response.status).toBe(201);
    expect(capturedBody).toMatchObject({ tokenMint: USDC_MINT, amount: "4415000000", hopCount: 3 });
    expect(await response.json()).toMatchObject({
      cluster: "mainnet-beta",
      transferId: "a".repeat(64),
      tokenMint: USDC_MINT,
      recentBlockhash: BLOCKHASH,
      lastValidBlockHeight: 463_795_045,
      payment: { amount: "4437075000", solAmount: "12332698" },
    });
  });

  it("maps MH_091 to 503 with rent-exempt guidance without leaking keys", async () => {
    const stubClient = {
      environment: "production",
      create: () => Promise.reject(new MultiHopperError("MH_091", `insufficient rent ${LIVE_FAKE_KEY}`, 503, "req_1", false)),
    } as unknown as MultiHopperClient;
    const response = await createPayoutResponse(
      new Request("https://preview.invalid/api/payouts", { method: "POST", body: JSON.stringify(validPayload) }),
      mainnetEnv,
      { client: () => stubClient },
    );
    expect(response.status).toBe(503);
    const text = await response.text();
    expect(text).toContain("890,880 lamports");
    expect(text).not.toContain(LIVE_FAKE_KEY);
  });

  it("reads transfer status and never shows v2 completed as delivered", async () => {
    const stubClient = {
      environment: "production",
      getTransfer: () =>
        Promise.resolve({
          transferId: "a".repeat(64),
          referenceId: "qp-mainnet-test-01",
          status: "completed",
          amount: "4415000000",
          tokenMint: USDC_MINT,
          refundAddress: SAMPLE_PAYER,
          payer: SAMPLE_PAYER,
          fees: { platformFee: "22075000", hopFeeLamports: "6000000", networkFeeLamports: "0", screeningFeeLamports: "0", intermediateHops: 3 },
        }),
    } as unknown as MultiHopperClient;

    const statusRes = await getPayoutResponse(
      new Request(`https://preview.invalid/api/payouts?transferId=${"a".repeat(64)}`),
      mainnetEnv,
      { client: () => stubClient },
    );
    expect(statusRes.status).toBe(200);
    expect(await statusRes.json()).toMatchObject({
      cluster: "mainnet-beta",
      rawStatus: "completed",
      status: "closed_unverified",
      label: "Closed, needs checking",
      tone: "problem",
    });

    const bhRes = await getPayoutResponse(new Request("https://preview.invalid/api/payouts?blockhash=1"), mainnetEnv, {
      blockhash: () => Promise.resolve({ blockhash: BLOCKHASH, lastValidBlockHeight: 123 }),
    });
    expect(bhRes.status).toBe(200);
    expect(await bhRes.json()).toEqual({ cluster: "mainnet-beta", recentBlockhash: BLOCKHASH, lastValidBlockHeight: 123 });
  });
});
