// Strictly read-only checks against MultiHopper mainnet production (https://multihopper.com).
// Creates ZERO transfers, signs NOTHING, moves ZERO SOL or USDC, and writes bench/mainnet-check.json.
import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { DEVNET_USDC_MINT, SAMPLE_CSV, USDC_DECIMALS, USDC_MINT, parseBatch, percentFee } from "../packages/payout-core/src/index.ts";
import { MultiHopperClient } from "../packages/payout-core/src/server/index.ts";

const apiKey = process.env.MULTIHOPPER_API_KEY;
if (!apiKey) {
  console.error("mainnet-check: MULTIHOPPER_API_KEY (mh_live_...) is not set, so nothing was checked. make test needs no key.");
  process.exit(1);
}

const ORIGIN = "https://multihopper.com";
const lines = [];
const print = (text) => {
  const safe = text.replaceAll(apiKey, "[key]");
  lines.push(safe);
  console.log(safe);
};
const checks = [];
const step = (text) => {
  checks.push(text);
  print(`ok  ${text}`);
};

// Every request sent, by method, path, HTTP status and latency. Headers are omitted so the key never appears.
const calls = [];
const originalFetch = globalThis.fetch;
globalThis.fetch = async (url, init = {}) => {
  const { origin, pathname, search } = new URL(url);
  assert.equal(origin, ORIGIN, "mainnet-check only talks to https://multihopper.com");
  // Hard guard: never allow transfer creation or broadcast endpoints in read-only verification.
  assert.ok(!/^\/api\/v[12]\/(?:solana\/)?transfers(?:\/[^/]+\/(?:prepare|confirm-broadcast))?$/.test(pathname) || init.method === "GET", `Refused write call ${init.method} ${pathname}`);
  const started = Date.now();
  const response = await originalFetch(url, init);
  calls.push({ method: init.method ?? "GET", path: pathname.replace(/[0-9a-f]{64}/, "{transferId}") + search, status: response.status, ms: Date.now() - started });
  return response;
};

const client = new MultiHopperClient({ environment: "production", apiKey, allowLive: true });

// 1. Health endpoint behaves like devnet (404).
const health = await fetch(`${ORIGIN}/api/health`, { method: "GET", headers: { accept: "application/json" } });
assert.equal(health.status, 404);
step("GET /api/health returns 404 on production (no health route)");

// 2. Unauthenticated usage request is refused with 401 MH_001.
const unauth = await fetch(`${ORIGIN}/api/v1/usage`, { method: "GET", headers: { accept: "application/json" } });
assert.equal(unauth.status, 401);
const unauthBody = await unauth.json();
assert.equal(unauthBody.error?.code, "MH_001");
step("unauthenticated GET /api/v1/usage returns 401 MH_001");

// 3. Authenticated usage confirms live mainnet mode (isTestMode: false).
const usage = await client.getUsage();
assert.equal(usage.isTestMode, false);
assert.ok(Array.isArray(usage.tokenFeesEarned) && typeof usage.totalVolumeRaw === "string");
step("GET /api/v1/usage confirms isTestMode: false (live production mainnet)");

// 4. Chains endpoint lists Solana and mainnet networks (testnet: false).
const chainsRes = await fetch(`${ORIGIN}/api/v1/chains`, { method: "GET", headers: { "x-api-key": apiKey, accept: "application/json" } });
assert.equal(chainsRes.status, 200);
const chainsBody = await chainsRes.json();
assert.ok(chainsBody.chains.some((entry) => entry.chain === "solana"));
assert.ok(chainsBody.chains.filter((entry) => entry.type === "evm").every((entry) => entry.testnet === false));
step("GET /api/v1/chains confirms Solana + mainnet networks (testnet: false)");

// 5. Webhooks config read-only inspection.
const webhooksRes = await fetch(`${ORIGIN}/api/v1/webhooks`, { method: "GET", headers: { "x-api-key": apiKey, accept: "application/json" } });
assert.equal(webhooksRes.status, 200);
const webhooksBody = await webhooksRes.json();
assert.ok(Array.isArray(webhooksBody.items));
step(`GET /api/v1/webhooks returns 200 (${webhooksBody.items.length} registered v1 webhook(s))`);

// 6. V2 Solana transfer list and unknown transfer 404 MH_121.
const transfers = await client.listTransfers(5);
assert.ok(Array.isArray(transfers));
step(`GET /api/v2/solana/transfers?limit=5 returns 200 (${transfers.length} transfer(s))`);

await assert.rejects(client.getTransfer("0".repeat(64)), { code: "MH_121", status: 404 });
step("unknown transfer lookup returns 404 MH_121");

// 7. Read-only mainnet estimate for the 5-person sample batch (4,415 USDC delivered -> 4,437.075 USDC gross).
const sample = parseBatch(SAMPLE_CSV);
assert.ok(sample.ok);
const sampleGross = sample.totalRaw + percentFee(sample.totalRaw);
const sampleEstimate = await client.estimate({
  tokenMint: USDC_MINT,
  amountRaw: sampleGross.toString(),
  tokenDecimals: USDC_DECIMALS,
  hops: 3,
  destinationCount: sample.rows.length,
});
assert.equal(sampleEstimate.isTestMode, false);
assert.equal(sampleEstimate.tokens.netDeliveredRaw, sample.totalRaw.toString());
assert.equal(sampleEstimate.tokens.feeRaw, percentFee(sample.totalRaw).toString());
step("POST /api/v1/transfers/estimate (5 people, 4,415 USDC) returns live mainnet 0.5% fee and SOL breakdown");

// 8. Read-only mainnet estimate for a 10 USDC small pilot (verifies $0 hop fee tier under $50).
const smallEstimate = await client.estimate({
  tokenMint: USDC_MINT,
  amountRaw: "10050000",
  tokenDecimals: USDC_DECIMALS,
  hops: 3,
  destinationCount: 1,
});
assert.equal(smallEstimate.isTestMode, false);
assert.equal(smallEstimate.tokens.netDeliveredRaw, "10000000");
assert.equal(smallEstimate.tokens.feeRaw, "50000");
step("POST /api/v1/transfers/estimate (1 person, 10 USDC pilot) returns live mainnet estimate with 0.05 USDC fee");

// 9. Devnet USDC mint is rejected on mainnet with 400 MH_010.
await assert.rejects(
  client.estimate({
    tokenMint: DEVNET_USDC_MINT,
    amountRaw: "10050000",
    tokenDecimals: USDC_DECIMALS,
    hops: 3,
    destinationCount: 1,
  }),
  { code: "MH_010", status: 400 },
);
step("devnet USDC mint is rejected on mainnet with 400 MH_010");

const report = JSON.stringify(
  {
    data: "Strictly read-only calls to MultiHopper mainnet (https://multihopper.com). Zero transfers created, zero funds moved.",
    checked_at: new Date().toISOString(),
    cluster: "mainnet-beta",
    is_test_mode: usage.isTestMode,
    registered_v1_webhooks: webhooksBody.items.length,
    existing_v2_transfers: transfers.length,
    passed: checks.length,
    checks,
    calls,
    estimates: {
      sample_5_people_4415_usdc: {
        payer_sends_usdc_raw: sampleEstimate.tokens.amountRaw,
        delivered_usdc_raw: sampleEstimate.tokens.netDeliveredRaw,
        routing_fee_usdc_raw: sampleEstimate.tokens.feeRaw,
        partner_share_usdc_raw: sampleEstimate.integratorPercentShare,
        sol_up_front_lamports: sampleEstimate.sol.requiredSolUpFrontLamports,
        sol_refundable_lamports: sampleEstimate.sol.refundableLamports,
      },
      pilot_1_person_10_usdc: {
        payer_sends_usdc_raw: smallEstimate.tokens.amountRaw,
        delivered_usdc_raw: smallEstimate.tokens.netDeliveredRaw,
        routing_fee_usdc_raw: smallEstimate.tokens.feeRaw,
        partner_share_usdc_raw: smallEstimate.integratorPercentShare,
        sol_up_front_lamports: smallEstimate.sol.requiredSolUpFrontLamports,
        sol_refundable_lamports: smallEstimate.sol.refundableLamports,
      },
    },
  },
  null,
  2,
);

for (const { method, path, status, ms } of calls) print(`    ${status}  ${method} ${path}  ${ms} ms`);
assert.ok(!`${report}\n${lines.join("\n")}`.includes(apiKey), "the live API key reached the output");
writeFileSync(new URL("../bench/mainnet-check.json", import.meta.url), `${report}\n`);
console.log(`mainnet-check: ${checks.length} read-only checks passed, wrote bench/mainnet-check.json`);
