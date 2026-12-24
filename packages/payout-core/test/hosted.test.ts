import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { HostedQuote } from "../src/index.ts";
import { MultiHopperClient, hostedClient, quoteResponse, signWebhook, webhookResponse } from "../src/server/index.ts";
import { FAKE_KEY, type FakeMultiHopper, startFakeMultiHopper } from "./fake-multihopper.ts";

const SECRET = "whsec_local_test";
const env = { MULTIHOPPER_BASE_URL: "https://devnet.multihopper.com", MULTIHOPPER_API_KEY: FAKE_KEY, MULTIHOPPER_WEBHOOK_SECRET: SECRET };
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

describe("hosted quote", () => {
  it("asks for the amount plus 0.5%, so the total people receive stays whole", async () => {
    const response = await quote("amount=4415000000&people=5");
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({
      network: "devnet", people: 5, deliveredRaw: "4415000000", feeRaw: "22075000", partnerShareRaw: "11037500", payerSendsRaw: "4437075000",
    } satisfies Partial<HostedQuote>);
    expect(fake.created).toHaveLength(0);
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
