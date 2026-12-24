// Runs the payout flow against the local fake API, records the numbers, then checks the docs against them.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { parse } from "yaml";
import { PREVIEW_SCOPE } from "../apps/web/src/preview.ts";
import { QUALIFYING_THRESHOLD_RAW, SAMPLE_CSV, SAMPLE_PAYER, SAMPLE_SOL_PRICE_CENTS, USDC_MINT, exclusionReason, formatUsdc, ledgerVolume, parseBatch, previewFees, reconcile } from "../packages/payout-core/src/index.ts";
import { Ledger, MultiHopperClient, PayoutService, handleWebhook, signWebhook, toVolumeRecord } from "../packages/payout-core/src/server/index.ts";
import { FAKE_KEY, paid, startFakeMultiHopper } from "../packages/payout-core/test/fake-multihopper.ts";

const root = fileURLToPath(new URL("..", import.meta.url));
const read = (file) => readFileSync(join(root, file), "utf8");
const step = (text) => console.log(`ok  ${text}`);
const scratch = mkdtempSync(join(tmpdir(), "quietpay-verify-"));
const fake = await startFakeMultiHopper();
let results;

try {
  // 1. The flow, with a ledger on disk.
  const ledger = new Ledger(join(scratch, "ledger.jsonl"));
  const client = new MultiHopperClient({ environment: "devnet", apiKey: FAKE_KEY, origin: fake.origin });
  const service = new PayoutService({ client, ledger });
  const input = { csv: SAMPLE_CSV, payer: SAMPLE_PAYER };
  const file = parseBatch(SAMPLE_CSV);
  assert.ok(file.ok);

  const batch = await service.submit(input);
  await assert.rejects(service.submit(input), { name: "InvalidBatchError" });
  assert.equal(fake.created.length, 1);
  step("(a) the same external_ids cannot be sent twice");

  fake.set(batch.transferId, { status: "delivered", progress: paid(5) });
  const event = JSON.stringify({ transferId: batch.transferId });
  assert.equal(await handleWebhook(service, "whsec_local", event, signWebhook(event, "whsec_other")), 401);
  assert.equal((await ledger.findByTransferId(batch.transferId)).status, "awaiting_payment");
  step("(b) a forged webhook gets 401 and changes nothing");
  assert.equal(await handleWebhook(service, "whsec_local", event, signWebhook(event, "whsec_local")), 200);
  const delivered = await ledger.findByTransferId(batch.transferId);
  assert.equal(delivered.status, "delivered");
  step("a signed webhook makes the ledger read the delivered status from the API");

  const refusing = new PayoutService({ client, ledger: new Ledger() });
  const refused = await refusing.submit({ ...input, hopCount: 4 });
  fake.set(refused.transferId, { status: "refunded", refundReason: "screening_refused" });
  await refusing.refresh(refused.transferId);
  fake.set(refused.transferId, { status: "completed", refundReason: null });
  const afterRefusal = await refusing.refresh(refused.transferId);
  assert.equal(afterRefusal.status, "screening_refused");
  step("(c) a screening refusal never turns into a success");

  const live = toVolumeRecord({ ...delivered, isTestMode: false });
  const wouldCount = ledgerVolume([live]).qualifyingRaw;
  assert.equal(wouldCount, file.totalRaw);
  const excluded = Object.fromEntries(
    [
      ["test_mode", { isTestMode: true }],
      ["failed", { status: "failed" }],
      ["refunded", { status: "refunded" }],
      ["evm", { chain: "evm" }],
      ["free", { collectedFeeRaw: 0n }],
    ].map(([name, change]) => {
      const record = { ...live, ...change };
      assert.notEqual(exclusionReason(record), null, name);
      return [name, Number(ledgerVolume([record]).qualifyingRaw)];
    }),
  );
  assert.deepEqual(new Set(Object.values(excluded)), new Set([0]));
  step("(d) test, failed, refunded, EVM and free transfers count as $0");

  const actual = await service.reconcile();
  assert.equal(actual.adoptedRaw, 0n);
  // The devnet answer in the shape of a production one: not test mode, and fees in production USDC.
  const testUsage = await client.getUsage();
  const usage = { ...testUsage, isTestMode: false, tokenFeesEarned: testUsage.tokenFeesEarned.map((fee) => ({ ...fee, tokenMint: USDC_MINT })) };
  const lower = reconcile({ qualifyingRaw: wouldCount * 2n, countedTransfers: 2, excluded: [] }, usage);
  assert.deepEqual([lower.state, lower.adoptedRaw], ["mismatch", wouldCount]);
  step("when our ledger and usage disagree, the smaller figure is used and a warning is raised");

  // 2. The test suite, counted from its own report. Skipped tests fail this check.
  const report = join(scratch, "tests.json");
  const suite = spawnSync("pnpm", ["exec", "vitest", "run", "--reporter=json", `--outputFile=${report}`], { cwd: root, encoding: "utf8" });
  assert.equal(suite.status, 0, suite.stdout + suite.stderr);
  const { numTotalTests, numPassedTests, numPendingTests, numTodoTests } = JSON.parse(readFileSync(report, "utf8"));
  assert.deepEqual([numPassedTests, numPendingTests, numTodoTests], [numTotalTests, 0, 0]);
  step(`${numPassedTests} tests passed, none skipped`);

  const fees = previewFees({ deliveredRaw: file.totalRaw, recipients: file.rows.length, hopCount: 3, solPriceCents: SAMPLE_SOL_PRICE_CENTS });
  results = {
    data: "Local fake API and a sample file. No real transfer has been made.",
    production: { qualifying_volume_usd: 0, transfers: 0, customers: 0, threshold_usd: Number(QUALIFYING_THRESHOLD_RAW / 1_000_000n) },
    tests: { passed: numPassedTests, skipped: 0 },
    sample: {
      people: file.rows.length,
      delivered_usdc: formatUsdc(file.totalRaw),
      routing_fee_usdc: formatUsdc(fees.percentFeeRaw),
      partner_share_usdc: formatUsdc(fees.partnerShareRaw),
      payer_sends_usdc: formatUsdc(fees.totalUsdcRaw),
      volume_if_it_were_real_usd: formatUsdc(wouldCount),
      volume_counted_usd: Number(actual.adoptedRaw),
    },
    guards: {
      a_same_external_id_transfers_created: 1,
      b_forged_webhook_http_status: 401,
      c_status_after_screening_refusal: afterRefusal.status,
      d_excluded_volume_usd: excluded,
    },
  };
} finally {
  await fake.close();
  rmSync(scratch, { recursive: true });
}
writeFileSync(join(root, "bench/results.json"), `${JSON.stringify(results, null, 2)}\n`);
step("wrote bench/results.json");

// 3. README and submission.yaml must say the same thing.
const readme = read("README.md");
const top = readme.split("\n").slice(0, 50).join("\n");
const browser = JSON.parse(read("bench/web-check.json"));
const devnet = JSON.parse(read("bench/devnet-check.json"));
const webhook = JSON.parse(read("bench/webhook-check.json"));
const facts = [
  `${results.tests.passed} tests`,
  `${browser.passed} browser checks`,
  `${devnet.passed} devnet checks`,
  `${results.sample.payer_sends_usdc} USDC`,
  `${results.sample.routing_fee_usdc} USDC`,
  `${webhook.passed} webhook checks`,
  `webhook ID ${webhook.webhook_id}`,
  "Production volume: $0",
  PREVIEW_SCOPE,
];
const draft = read("docs/SUPERTEAM-SUBMISSION-DRAFT.md");
for (const [name, text] of [["README.md", readme], ["The submission draft", draft]]) {
  for (const fact of facts) assert.ok(text.includes(fact), `${name} does not say "${fact}"`);
}
assert.match(top, /## Scope & Limitations/);
step("README and submission draft numbers match the measured numbers");

const captions = read("docs/demo/quietpay-v1-silent-1080p.srt");
for (const fact of [`${results.tests.passed} tests`, `${results.sample.payer_sends_usdc} USDC`, `${results.sample.routing_fee_usdc} USDC`, "Production volume is $0", PREVIEW_SCOPE]) {
  assert.ok(captions.includes(fact), `The captions do not say "${fact}"`);
}
const [, minutes] = captions.trim().match(/.*--> 00:(\d\d):\d\d,\d{3}/s);
assert.ok(Number(minutes) < 2, "The video is 2 minutes or longer");
step("video captions match the measured numbers");

const submission = parse(read("submission.yaml"));
assert.equal(submission.eligibility_gate.current_value, results.production.qualifying_volume_usd);
assert.equal(submission.eligibility_gate.qualifying_volume_usd_min, results.production.threshold_usd);
for (const { id, source_sentence: sentence } of submission.fields) {
  assert.ok(top.includes(sentence), `The README table is missing the official sentence for ${id}`);
}
const isEmpty = (field) => field.value === null || field.video_url === null;
assert.ok(submission.fields.every((field) => field.video_url !== null || field.video_plays === false), "video_plays needs a video_url");
const empty = submission.fields.filter(isEmpty).length;
step(`submission.yaml matches; ${empty} of ${submission.fields.length} required fields are still empty`);

// Every [`name`](file#L12) link must point at a line that contains the name, and other links must exist.
let links = 0;
for (const doc of ["README.md", "docs/MULTIHOPPER-API.md", "docs/BATCH-STORE.md", "docs/ONBOARDING.md", "docs/SUPERTEAM-SUBMISSION-DRAFT.md"]) {
  for (const [, label, target] of read(doc).matchAll(/\[([^\]]+)\]\((?!https?:)([^)]+)\)/g)) {
    const [path, line] = target.split("#L");
    const file = join(root, dirname(doc), path);
    assert.ok(existsSync(file), `${doc}: ${path} does not exist`);
    if (line) assert.ok(readFileSync(file, "utf8").split("\n")[Number(line) - 1]?.includes(label.replaceAll("`", "")), `${doc}: ${target} does not contain ${label}`);
    links += 1;
  }
}
step(`${links} links in the docs point at the right place`);
console.log("verify: passed");
