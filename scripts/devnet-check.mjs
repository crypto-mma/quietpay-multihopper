// Runs the product's own client and payout service against the real devnet API and records what it answered.
// It creates one payment request and never pays it, so no money moves and nothing is signed.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DEVNET_USDC_MINT, SAMPLE_CSV, SAMPLE_PAYER, USDC_MINT, parseBatch, previewFees } from "../packages/payout-core/src/index.ts";
import { Ledger, MultiHopperClient, PayoutService } from "../packages/payout-core/src/server/index.ts";

const apiKey = process.env.MULTIHOPPER_API_KEY;
if (!apiKey) {
  console.error("devnet-check: MULTIHOPPER_API_KEY is not set, so nothing was checked. make test needs no key.");
  process.exit(1);
}

const lines = [];
const print = (text) => {
  lines.push(text);
  console.log(text.replaceAll(apiKey, "[key]"));
};
const checks = [];
const step = (text) => {
  checks.push(text);
  print(`ok  ${text}`);
};

// Every request the product sends, by method, path and answer. Headers are left out, so the key is too.
const calls = [];
const bodies = [];
const send = globalThis.fetch;
globalThis.fetch = async (url, init) => {
  const { origin, pathname, search } = new URL(url);
  assert.equal(origin, "https://devnet.multihopper.com");
  const started = Date.now();
  const response = await send(url, init);
  calls.push({ method: init.method, path: pathname.replace(/[0-9a-f]{64}/, "{transferId}") + search, status: response.status, ms: Date.now() - started });
  if (init.body) bodies.push(init.body);
  return response;
};

const scratch = mkdtempSync(join(tmpdir(), "quietpay-devnet-"));
let quote;
try {
  const client = new MultiHopperClient({ environment: "devnet", apiKey });
  const service = new PayoutService({ client, ledger: new Ledger(join(scratch, "ledger.jsonl")) });

  const usage = await client.getUsage();
  assert.equal(usage.isTestMode, true);
  assert.ok(Array.isArray(usage.tokenFeesEarned) && typeof usage.totalVolumeRaw === "string");
  step("usage answers in test mode with the fields the volume check reads");

  // New ids on every run, so a run never gets the stored answer of an earlier one.
  const run = Date.now().toString(36);
  const csv = SAMPLE_CSV.replace(/^(\w+-[\w-]+),/gm, `$1-${run},`);
  const { rows, totalRaw } = parseBatch(csv);
  const batch = await service.submit({ csv, payer: SAMPLE_PAYER });
  assert.equal(batch.status, "awaiting_payment");
  assert.equal(batch.request.tokenMint, DEVNET_USDC_MINT);
  assert.equal(batch.needsReview, null);
  step(`one payment request covers ${rows.length} people and waits for payment`);

  const { payment, fees } = batch;
  assert.equal(BigInt(payment.amount), totalRaw + (totalRaw * 50n) / 10_000n);
  assert.equal(BigInt(payment.solAmount), BigInt(fees.hopFeeLamports) + BigInt(fees.networkFeeLamports) + BigInt(fees.screeningFeeLamports));
  step("the payer is asked for the total plus 0.5%, and for SOL equal to the three SOL fees");

  const transfer = await client.getTransfer(batch.transferId);
  const preview = previewFees({ deliveredRaw: totalRaw, recipients: rows.length, hopCount: 3, solPriceCents: 1n, newTokenAccounts: rows.length, rules: "devnet" });
  assert.deepEqual(
    [transfer.screening.screens, fees.intermediateHops, fees.networkFeeLamports, fees.hopFeeLamports],
    [preview.screens, preview.intermediateHops, preview.networkFeeLamports.toString(), preview.hopFeeLamports.toString()],
  );
  step("screens, hops, hop fee and network fee equal our devnet fee rules");

  assert.equal((await client.create(batch.request, batch.idempotencyKey)).transferId, batch.transferId);
  step("the same key and body return the same transfer");
  await assert.rejects(client.create({ ...batch.request, hopCount: 4 }, batch.idempotencyKey), { code: "MH_071", status: 409 });
  step("the same key with another body is refused with MH_071");
  await assert.rejects(client.create({ ...batch.request, tokenMint: USDC_MINT }, `qp-mint-${run}`), { code: "MH_122", status: 400 });
  step("the production USDC mint is refused with MH_122");

  assert.equal((await client.findByReference(batch.batchRef, batch.createdAt)).transferId, batch.transferId);
  step("resume can find the transfer by our reference in the list");
  await assert.rejects(client.getTransfer("0".repeat(64)), { code: "MH_121", status: 404 });
  step("an unknown transfer is refused with MH_121");

  assert.equal((await service.refresh(batch.transferId)).status, "awaiting_payment");
  const { state, adoptedRaw } = await service.reconcile();
  assert.deepEqual([state, adoptedRaw], ["test_mode", 0n]);
  step("the unpaid test transfer counts as $0");

  for (const { name, externalId, purpose } of rows) {
    for (const body of bodies) for (const text of [name, externalId, purpose]) assert.ok(!body.includes(text), "a private CSV field was sent");
  }
  step("no name, purpose or external_id from the CSV was sent");

  quote = {
    people: rows.length,
    hops: 3,
    payment_usdc_raw: payment.amount,
    payment_lamports: payment.solAmount,
    screens: transfer.screening.screens,
    screening_lamports: fees.screeningFeeLamports,
    hop_fee_lamports: fees.hopFeeLamports,
    network_fee_lamports: fees.networkFeeLamports,
  };
} finally {
  rmSync(scratch, { recursive: true });
}

const report = JSON.stringify(
  { data: "Real calls to the MultiHopper devnet. The payment request was not paid and no money moved.", checked_at: new Date().toISOString(), passed: checks.length, checks, calls, quote },
  null,
  2,
);
for (const { method, path, status, ms } of calls) print(`    ${status}  ${method} ${path}  ${ms} ms`);
assert.ok(!`${report}\n${lines.join("\n")}`.includes(apiKey), "the key reached the output");
writeFileSync(new URL("../bench/devnet-check.json", import.meta.url), `${report}\n`);
console.log(`devnet-check: ${checks.length} checks passed, wrote bench/devnet-check.json`);
