// Sends signed and forged webhooks to the hosted receiver and records what it answers.
// Without keys it sends the two forgeries anyone can send. With both devnet keys it runs everything, asks
// MultiHopper for one unpaid devnet quote so that a real event goes out, and writes bench/webhook-check.json.
import assert from "node:assert/strict";
import { generateKeyPairSync } from "node:crypto";
import { writeFileSync } from "node:fs";
import { DEVNET_USDC_MINT, encodeAddress } from "../packages/payout-core/src/index.ts";
import { signWebhook } from "../packages/payout-core/src/server/index.ts";

const RECEIVER = "https://quietpay-multihopper.vercel.app/api/webhook";
const DEVNET = "https://devnet.multihopper.com";
const { MULTIHOPPER_API_KEY: apiKey, MULTIHOPPER_WEBHOOK_SECRET: secret } = process.env;

const checks = [];
const body = JSON.stringify({ event: "transfer.completed", transferId: `check-${Date.now()}` });
const deliver = async (name, expected, signature, sent = body) => {
  const response = await fetch(RECEIVER, { method: "POST", headers: { "content-type": "application/json", ...(signature && { "x-mh-signature": signature }) }, body: sent });
  assert.equal(response.status, expected, name);
  checks.push({ name, status: response.status });
  console.log(`ok  ${response.status}  ${name}`);
};

await deliver("no signature is refused", 401);
await deliver("a made-up signature is refused", 401, "0".repeat(64));
if (!apiKey || !secret) {
  console.log("webhook-check: 2 public checks passed. The signed ones need the devnet key and webhook secret, so nothing was written.");
  process.exit(0);
}
await deliver("a signature made with another secret is refused", 401, signWebhook(body, "another secret"));
await deliver("a body changed after signing is refused", 401, signWebhook(body, secret), `${body} `);
await deliver("a valid signature is accepted", 200, signWebhook(body, secret));
await deliver("the same event sent again is accepted again", 200, signWebhook(body, secret));

const ask = async (path, init) => {
  const response = await fetch(DEVNET + path, { ...init, headers: { "x-api-key": apiKey, "content-type": "application/json", ...init?.headers } });
  assert.ok(response.ok, `${path} answered ${response.status}`);
  return response.json();
};
const { items } = await ask("/api/v1/webhooks");
const endpoint = items.find((item) => item.url === RECEIVER && item.isActive);
assert.ok(endpoint, "MultiHopper devnet has no active webhook for this receiver");
checks.push({ name: "MultiHopper devnet lists this receiver as active", webhook_id: endpoint.id });
console.log(`ok  MultiHopper devnet lists this receiver as active, webhook ID ${endpoint.id}`);

const wallet = () => encodeAddress(generateKeyPairSync("ed25519").publicKey.export({ type: "spki", format: "der" }).subarray(-32));
const externalId = `qp-webhook-${Date.now()}`;
const quote = await ask("/api/v1/transfers", {
  method: "POST",
  headers: { "idempotency-key": externalId },
  body: JSON.stringify({
    tokenMint: DEVNET_USDC_MINT, tokenSymbol: "USDC", tokenDecimals: 6, amountRaw: "5000000", amountTokens: "5",
    sourceOwner: wallet(), destinations: [{ wallet: wallet(), amountRaw: "5000000" }], hops: 3, arrivalSeconds: 60, externalId,
  }),
});
console.log(`    unpaid devnet quote ${quote.id} created. MultiHopper now sends its own event; the server log shows the answer.`);

const report = { data: "Real requests to the hosted devnet receiver. No transfer was paid.", receiver: RECEIVER, webhook_id: endpoint.id, checked_at: new Date().toISOString(), passed: checks.length, checks };
writeFileSync(new URL("../bench/webhook-check.json", import.meta.url), `${JSON.stringify(report, null, 2)}\n`);
console.log(`webhook-check: ${checks.length} checks passed, wrote bench/webhook-check.json`);
