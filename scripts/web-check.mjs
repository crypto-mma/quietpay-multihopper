// Drives the built app in a real browser at desktop and phone width, in both devnet preview and mainnet-beta live mode.
import assert from "node:assert/strict";
import { mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { extname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright";
import { DEVNET_USDC_MINT, SAMPLE_PAYER, USDC_MINT, isPayableWallet } from "../packages/payout-core/src/index.ts";
import { MAINNET_SCOPE, PREVIEW_SCOPE } from "../apps/web/src/preview.ts";

const root = fileURLToPath(new URL("..", import.meta.url));
const dist = join(root, "apps/web/dist");
const shots = join(root, "docs/screenshots");
mkdirSync(shots, { recursive: true });

const checks = [];
const check = (name, run) => {
  run();
  checks.push(name);
  console.log(`ok  ${name}`);
};

// 1. Nothing secret or untrue ships to the browser.
const bundle = readdirSync(join(dist, "assets")).filter((name) => /\.(js|css)$/.test(name)).map((name) => readFileSync(join(dist, "assets", name), "utf8")).join("\n");
for (const text of ["x-api-key", "mh_live_", "mh_test_", "whsec_"]) {
  check(`bundle has no ${text}`, () => assert.ok(!bundle.includes(text)));
}

const TYPES = { ".html": "text/html", ".js": "text/javascript", ".css": "text/css", ".svg": "image/svg+xml", ".woff2": "font/woff2" };
const DEVNET_QUOTE = {
  network: "devnet", people: 5, deliveredRaw: "4415000000", feeRaw: "22075000", partnerShareRaw: "11037500", payerSendsRaw: "4437075000",
  solUpFrontLamports: "64720582", solRefundableLamports: "22701200", quotedAt: "2026-12-24T00:30:00.000Z",
};
const MAINNET_QUOTE = {
  network: "mainnet-beta", people: 5, deliveredRaw: "4415000000", feeRaw: "22075000", partnerShareRaw: "11037500", payerSendsRaw: "4437075000",
  solUpFrontLamports: "82720582", solRefundableLamports: "22701200", quotedAt: "2026-12-25T12:00:00.000Z",
};
const MAINNET_PAYOUT = {
  cluster: "mainnet-beta",
  transferId: "b".repeat(64),
  referenceId: "qp-main-check",
  status: "awaiting_payment",
  tokenMint: USDC_MINT,
  amount: "4415000000",
  payment: {
    address: "9xQeWvG816bUx9EPjHmaT23yvVM2ZWbrrpZb9PusVFin",
    amount: "4437075000",
    solAmount: "12332698",
    received: "0",
    payBy: "2026-12-25T13:00:00.000Z",
  },
  fees: {
    platformFee: "22075000",
    hopFeeLamports: "6000000",
    networkFeeLamports: "3856375",
    screeningFeeLamports: "2476323",
    intermediateHops: 3,
  },
  recentBlockhash: "41QEAxCXDR2Pds5MxYk18raMPhUS5tbPezDtbB99GGSx",
  lastValidBlockHeight: 463_795_045,
};
const MAINNET_STATUS = {
  cluster: "mainnet-beta",
  transferId: "b".repeat(64),
  rawStatus: "in_transit",
  status: "in_transit",
  label: "Routing",
  detail: "Moving through MultiHopper's hops.",
  tone: "neutral",
  payouts: { paid: 2, total: 5 },
  refundReason: null,
};

const askedFor = [];
const payoutBodies = [];
const server = createServer((request, response) => {
  const mode = request.headers["x-mode"] === "mainnet-beta" ? "mainnet-beta" : "devnet";
  if (request.url === "/api/config") {
    const config =
      mode === "mainnet-beta"
        ? { cluster: "mainnet-beta", liveEnabled: true, usdcMint: USDC_MINT, webhookPath: "/api/webhooks/multihopper" }
        : { cluster: "devnet", liveEnabled: false, usdcMint: DEVNET_USDC_MINT, webhookPath: "/api/webhook" };
    response.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(config));
    return;
  }
  if (request.url.startsWith("/api/quote")) {
    const width = request.headers["x-width"];
    if (mode === "mainnet-beta") {
      response.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(MAINNET_QUOTE));
      return;
    }
    const again = askedFor.some((each) => each.width === width);
    askedFor.push({ width, url: request.url });
    response.writeHead(200, { "content-type": again ? "application/json" : "text/html" }).end(again ? JSON.stringify(DEVNET_QUOTE) : "<!doctype html>");
    return;
  }
  if (request.url === "/api/payouts" && request.method === "POST") {
    let raw = "";
    request.on("data", (chunk) => {
      raw += String(chunk);
    });
    request.on("end", () => {
      payoutBodies.push(raw);
      response.writeHead(201, { "content-type": "application/json" }).end(JSON.stringify(MAINNET_PAYOUT));
    });
    return;
  }
  if (request.url.startsWith("/api/payouts?transferId=") && request.method === "GET") {
    response.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(MAINNET_STATUS));
    return;
  }
  const path = request.url === "/" ? "/index.html" : request.url;
  try {
    const file = readFileSync(join(dist, path));
    response.writeHead(200, { "content-type": TYPES[extname(path)] ?? "application/octet-stream" }).end(file);
  } catch {
    response.writeHead(404).end();
  }
});
await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
const origin = `http://127.0.0.1:${server.address().port}`;
const browser = await chromium.launch();

try {
  // Each width has its own browser context, so they run side by side.
  await Promise.all([[1440, 1000], [390, 844]].map(async ([width, height]) => {
    const context = await browser.newContext({ viewport: { width, height }, deviceScaleFactor: 2, permissions: ["clipboard-read", "clipboard-write"], extraHTTPHeaders: { "x-width": String(width), "x-mode": "devnet" } });
    const page = await context.newPage();
    // A fixed date keeps the screenshots the same from run to run.
    await page.clock.setFixedTime("2026-12-23T01:00:00Z");
    const problems = [];
    page.on("console", (message) => message.type() === "error" && problems.push(message.text()));
    page.on("pageerror", (error) => problems.push(error.message));
    page.on("request", (request) => !request.url().startsWith(origin) && problems.push(`outside request ${request.url()}`));

    const text = (id) => page.getByTestId(id).innerText();
    const run = () => page.getByRole("button", { name: /^Run (sample payout|the same file again)$/ });
    const fits = async (state) => {
      const over = await page.evaluate(() => {
        const edge = document.documentElement.clientWidth;
        const wide = [...document.querySelectorAll("body *")].filter((el) => !el.closest("textarea") && el.getBoundingClientRect().right > edge + 0.5);
        const cut = [...document.querySelectorAll("button, dd, dt, h1, h2, p, strong")].filter((el) => el.scrollWidth > el.clientWidth + 1 && getComputedStyle(el).display !== "inline");
        return { scroll: document.documentElement.scrollWidth - edge, wide: wide.length, cut: cut.map((el) => el.textContent.slice(0, 40)) };
      });
      check(`${width}px ${state}: nothing overflows`, () => assert.deepEqual(over, { scroll: 0, wide: 0, cut: [] }));
    };
    const shot = (name) => page.screenshot({ path: join(shots, `${name}-${width}.png`), fullPage: true });

    await page.goto(origin);
    await page.evaluate(() => document.fonts.ready);
    const badge = await text("mode-badge");
    check(`${width}px shows the preview badge`, () => assert.equal(badge, "Devnet preview"));
    const scope = page.getByTestId("preview-scope");
    const seenAt = await scope.evaluate((el) => el.getBoundingClientRect().bottom);
    const scopeText = await scope.innerText();
    check(`${width}px first screen says what is not built yet`, () => {
      assert.equal(scopeText, PREVIEW_SCOPE);
      assert.ok(seenAt < height);
    });
    const body = await page.locator("body").innerText();
    check(`${width}px makes no anonymity, audit or live payment claim`, () => {
      assert.doesNotMatch(body, /real payouts open|your own wallet|you approve/i);
      assert.doesNotMatch(body, /anonym|untraceable|audited|audit passed|guarantee/i);
      assert.match(body, /Reduces casual linkability; public-chain history remains visible/);
    });
    await fits("empty");
    await shot("empty");

    // 2. One click loads the sample with exact costs.
    await page.getByRole("button", { name: "Load 5-person sample" }).click();
    const people = await page.getByRole("list", { name: "Recipients" }).getByRole("listitem").count();
    const send = await text("you-send");
    check(`${width}px sample shows 5 people and 4,437.075 USDC`, () => assert.deepEqual([people, send.replace(/\s+/g, " ")], [5, "4,437.075 USDC"]));
    await fits("sample loaded");

    // The live quote is asked for by a person, never on its own, and carries no name or wallet.
    assert.equal(askedFor.some((each) => each.width === String(width)), false);
    await page.getByRole("button", { name: "Get a live quote" }).click();
    await page.getByText("No answer from MultiHopper devnet.").waitFor();
    const figures = await page.getByTestId("live-quote").count();
    check(`${width}px a useless quote answer shows an error and no figures`, () => assert.equal(figures, 0));
    await page.getByRole("button", { name: "Get a live quote" }).click();
    const live = await text("live-quote");
    check(`${width}px live quote shows the answer and says it is the test network`, () => {
      assert.match(live, /4,437\.075 USDC[\s\S]*22\.075 USDC[\s\S]*0\.0648 SOL[\s\S]*0\.0227 SOL[\s\S]*test network\. No transfer was created/);
      assert.deepEqual(askedFor.filter((each) => each.width === String(width)).map((each) => each.url), Array(2).fill("/api/quote?amount=4415000000&people=5"));
    });
    await fits("live quote");

    // 3. Delivered sample: receipt verifies, an edited copy does not, volume stays at zero.
    await run().click();
    await page.locator('[data-testid="run-status"][data-status="delivered"]').waitFor();
    await page.getByRole("button", { name: "Check this receipt" }).click();
    await page.getByText("Matches its hash code. On-chain settlement is the payment proof.").waitFor();
    await fits("delivered");
    await shot("delivered");
    const volume = await text("production-volume");
    const receipt = await text("receipt");
    check(`${width}px delivered sample still counts $0`, () => assert.equal(volume, "$0.00"));
    check(`${width}px receipt is marked as a sample`, () => assert.match(receipt, /Sample, no money moved/));
    await page.getByRole("button", { name: "Check an edited copy" }).click();
    await page.locator('[data-check="edited"]').waitFor();
    const verdict = await page.locator("[data-check]").innerText();
    check(`${width}px edited receipt is rejected`, () => assert.match(verdict, /^Does not match\./));

    await page.getByRole("button", { name: "Copy receipt" }).click();
    await page.locator('[data-check="copied"]').waitFor();
    const copied = await page.evaluate(() => navigator.clipboard.readText());
    check(`${width}px copies one person's receipt with its code and the sample label`, () => {
      assert.match(copied, /^QuietPay payment receipt \(sample, no money moved\)\n/);
      assert.ok(copied.includes(receipt.match(/QP-[0-9A-F-]+/)[0]));
      assert.equal(copied.match(/^Wallet:/gm).length, 1);
    });
    await page.evaluate(() => (navigator.clipboard.writeText = () => Promise.reject(new Error("blocked"))));
    await page.getByRole("button", { name: "Copy receipt" }).click();
    await page.locator('[data-check="copy_failed"]').waitFor();
    const refusedCopy = await page.locator("[data-check]").innerText();
    check(`${width}px says so when the clipboard is blocked`, () => assert.match(refusedCopy, /^Not copied\./));
    await fits("copy failed");

    // 4. The same file cannot be paid twice.
    await run().click();
    const blocked = await page.getByRole("alert").getByRole("listitem").count();
    check(`${width}px second run of the same file is blocked for all 5`, () => assert.equal(blocked, 5));
    await shot("blocked");

    // 5. Screening refusal: record every state the page ever shows.
    await page.reload();
    await page.getByRole("button", { name: "Load 5-person sample" }).click();
    await page.getByLabel("Screening refuses a wallet").check();
    await page.evaluate(() => {
      window.seen = [];
      const record = () => {
        for (const el of document.querySelectorAll('[data-testid="run-status"], [data-testid="receipt"]')) window.seen.push(`${el.dataset.status} ${el.innerText}`);
      };
      new MutationObserver(record).observe(document.body, { subtree: true, childList: true, attributes: true, characterData: true });
    });
    await run().click();
    await page.locator('[data-testid="run-status"][data-status="screening_refused"]').waitFor();
    await page.getByRole("button", { name: "Check this receipt" }).waitFor();
    await page.waitForTimeout(1500);
    const seen = await page.evaluate(() => window.seen);
    const refusedVolume = await text("production-volume");
    check(`${width}px refused payout never shows completed, delivered or a payment receipt`, () => {
      assert.ok(seen.length > 3);
      for (const state of seen) assert.doesNotMatch(state, /completed|delivered|payment receipt/i);
      assert.match(seen.at(-1), /screening_refused|Refused by screening/);
      assert.equal(refusedVolume, "$0.00");
    });
    await fits("refused");
    await shot("refused");

    // 6. Bad files stop before the run button.
    await page.getByRole("button", { name: "Edit CSV" }).click();
    const sample = await page.getByLabel("Payout CSV").inputValue();
    await page.getByLabel("Payout CSV").fill(sample.replace("bounty-117", "dec-eng-01").replace(",320.00", ",0"));
    const alert = await page.getByRole("alert").innerText();
    const disabled = await run().isDisabled();
    check(`${width}px duplicate external_id and zero amount are named and block the run`, () => {
      assert.match(alert, /dec-eng-01 is already on line 2/);
      assert.match(alert, /above zero/);
      assert.equal(disabled, true);
    });
    await fits("errors");
    await shot("errors");

    // 7. A full batch with long names and the largest amounts.
    const digits = Array.from("123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz");
    const wallet = sample.split("\n")[1].split(",")[3];
    const wallets = digits.map((digit) => `${wallet.slice(0, 20)}${digit}${wallet.slice(21)}`).filter(isPayableWallet).slice(0, 20);
    const rows = wallets.map((each, i) => `very-long-external-reference-for-the-payment-number-${i},Wolfeschlegelsteinhausen Contributor ${i},Quarterly infrastructure maintenance retainer,${each},2499.123456`);
    await page.getByLabel("Payout CSV").fill([sample.split("\n")[0], ...rows].join("\n"));
    const count = await page.getByRole("list", { name: "Recipients" }).getByRole("listitem").count();
    check(`${width}px takes 20 people`, () => assert.equal(count, 20));
    await fits("20 long rows");
    await shot("full-batch");

    // The longest cells the file check lets through, with no space to break at.
    const longest = ["i".repeat(64), "W".repeat(80), "M".repeat(120), wallets[0], "10000"].join(",");
    await page.getByLabel("Payout CSV").fill([sample.split("\n")[0], longest].join("\n"));
    await run().click();
    await page.getByRole("button", { name: "Check this receipt" }).waitFor();
    await fits("longest unbroken name");
    await page.getByLabel("Payout CSV").fill([sample.split("\n")[0], longest, longest.replace("W", "WW")].join("\n"));
    const tooLong = await page.getByRole("alert").innerText();
    check(`${width}px a name over the limit is refused`, () => assert.match(tooLong, /Shorten name to 80 characters/));
    await fits("long name errors");

    check(`${width}px has no console errors or outside requests`, () => assert.deepEqual(problems, []));
    await context.close();

    // 8. Mainnet-beta mode: distinct badge, mainnet quote, Phantom connect, v0 deposit tx signing and live status check.
    const mainContext = await browser.newContext({ viewport: { width, height }, deviceScaleFactor: 2, extraHTTPHeaders: { "x-width": String(width), "x-mode": "mainnet-beta" } });
    const mainPage = await mainContext.newPage();
    const mainProblems = [];
    mainPage.on("console", (message) => message.type() === "error" && mainProblems.push(message.text()));
    mainPage.on("pageerror", (error) => mainProblems.push(error.message));
    mainPage.on("request", (request) => !request.url().startsWith(origin) && mainProblems.push(`outside request ${request.url()}`));

    await mainPage.addInitScript((payerAddr) => {
      window.__signedTxMeta = null;
      window.phantom = {
        solana: {
          isPhantom: true,
          publicKey: null,
          async connect() {
            this.publicKey = { toBase58: () => payerAddr, toString: () => payerAddr };
            return { publicKey: this.publicKey };
          },
          async disconnect() {
            this.publicKey = null;
          },
          async signAndSendTransaction(tx) {
            const bytes = tx.serialize();
            window.__signedTxMeta = {
              version: tx.version,
              sigCount: bytes[0],
              v0Prefix: bytes[65],
              byteLength: bytes.length,
              summary: tx.summary,
            };
            return { signature: "5FakeMainnetSignature1111111111111111111111111111111111111111111" };
          },
        },
      };
    }, SAMPLE_PAYER);

    await mainPage.goto(origin);
    await mainPage.evaluate(() => document.fonts.ready);
    await mainPage.locator('[data-testid="mode-badge"][data-cluster="mainnet-beta"]').waitFor();
    const mainBadge = await mainPage.getByTestId("mode-badge").innerText();
    const mainScope = await mainPage.getByTestId("preview-scope").innerText();
    check(`${width}px mainnet-beta mode shows distinct live badge and scope`, () => {
      assert.equal(mainBadge, "Mainnet-beta (Live)");
      assert.equal(mainScope, MAINNET_SCOPE);
    });

    await mainPage.getByRole("button", { name: "Load 5-person sample" }).click();
    await mainPage.getByRole("button", { name: "Get a live quote" }).click();
    const mainQuote = await mainPage.getByTestId("live-quote").innerText();
    check(`${width}px mainnet-beta quote labels Solana mainnet-beta`, () => {
      assert.match(mainQuote, /0\.0828 SOL[\s\S]*on Solana mainnet-beta\. No transfer was created/);
    });

    await mainPage.getByRole("button", { name: "Connect Phantom" }).click();
    await mainPage.getByTestId("connected-wallet").waitFor();
    await mainPage.getByRole("button", { name: "Create mainnet deposit request" }).click();
    await mainPage.getByTestId("mainnet-deposit").waitFor();
    await mainPage.getByRole("button", { name: "Sign and send mainnet deposit" }).click();
    await mainPage.getByTestId("mainnet-signature").waitFor();
    const txMeta = await mainPage.evaluate(() => window.__signedTxMeta);
    check(`${width}px Phantom signs a valid Solana v0 deposit tx for exact USDC and SOL`, () => {
      assert.equal(txMeta.version, 0);
      assert.equal(txMeta.sigCount, 1);
      assert.equal(txMeta.v0Prefix, 0x80);
      assert.ok(txMeta.byteLength > 200 && txMeta.byteLength < 1232);
      assert.equal(txMeta.summary.usdcMint, USDC_MINT);
      assert.equal(txMeta.summary.usdcAmountRaw, "4437075000");
      assert.equal(txMeta.summary.solAmountLamports, "12332698");
    });

    await mainPage.getByRole("button", { name: "Check transfer status" }).click();
    const liveStatus = await mainPage.getByTestId("mainnet-status").innerText();
    check(`${width}px mainnet-beta polls live status and shows payout progress`, () => {
      assert.match(liveStatus, /Routing\.[\s\S]*2 of 5 paid/);
    });

    const mainOver = await mainPage.evaluate(() => {
      const edge = document.documentElement.clientWidth;
      const wide = [...document.querySelectorAll("body *")].filter((el) => !el.closest("textarea") && el.getBoundingClientRect().right > edge + 0.5);
      const cut = [...document.querySelectorAll("button, dd, dt, h1, h2, p, strong")].filter((el) => el.scrollWidth > el.clientWidth + 1 && getComputedStyle(el).display !== "inline");
      return { scroll: document.documentElement.scrollWidth - edge, wide: wide.length, cut: cut.map((el) => el.textContent.slice(0, 40)) };
    });
    check(`${width}px mainnet-beta deposit flow: nothing overflows`, () => assert.deepEqual(mainOver, { scroll: 0, wide: 0, cut: [] }));
    check(`${width}px mainnet-beta has no console errors or outside requests`, () => assert.deepEqual(mainProblems, []));
    await mainContext.close();
  }));

  check("mainnet deposit request sends no CSV names, purposes or external_ids", () => {
    assert.ok(payoutBodies.length === 2);
    for (const raw of payoutBodies) {
      assert.doesNotMatch(raw, /dec-eng-01|Maya Lin|bounty-117|Infrastructure/);
    }
  });
} finally {
  await browser.close();
  server.close();
}

writeFileSync(join(root, "bench/web-check.json"), `${JSON.stringify({ passed: checks.length, failed: 0, checks: checks.sort() }, null, 2)}\n`);
console.log(`web-check: ${checks.length} checks passed`);
