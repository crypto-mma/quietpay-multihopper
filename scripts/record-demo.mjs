// Records the silent demo: the live site first, then real command output. Writes the video, its captions and a contact sheet.
// Run it from a clone in a neutral folder such as /tmp/quietpay, because the test runner prints the folder name.
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright";
import { PREVIEW_SCOPE } from "../apps/web/src/preview.ts";

const HOST = "quietpay-multihopper.vercel.app";
const PAGE = { width: 1920, height: 900 }; // The remaining 180 px hold the caption.
const ZOOM = 1.35;
const LONGEST_PAUSE = 5300; // ms
const root = fileURLToPath(new URL("..", import.meta.url));
assert.ok(!/\/(Users|home)\//.test(root), "run this from a clone in a neutral folder, for example /tmp/quietpay");
assert.ok(process.env.MULTIHOPPER_API_KEY && process.env.MULTIHOPPER_WEBHOOK_SECRET, "both devnet keys are needed");

const out = join(root, "docs/demo");
const scratch = mkdtempSync(join(tmpdir(), "quietpay-demo-"));
mkdirSync(out, { recursive: true });
const dist = join(root, "apps/web/dist/assets");
const font = (name) => `url(data:font/woff2;base64,${readFileSync(join(dist, readdirSync(dist).find((file) => file.startsWith(`${name}-latin-wght`)))).toString("base64")})`;
const FONTS = `@font-face{font-family:Sans;src:${font("plus-jakarta-sans")};font-weight:200 800}@font-face{font-family:Mono;src:${font("jetbrains-mono")};font-weight:100 800}`;

const browser = await chromium.launch();
const context = await browser.newContext({ viewport: PAGE, permissions: ["clipboard-write"] });
const page = await context.newPage();
await page.addInitScript((zoom) => {
  addEventListener("DOMContentLoaded", () => {
    if (!location.protocol.startsWith("http")) return;
    document.documentElement.style.zoom = zoom;
    const cursor = document.createElement("div");
    cursor.innerHTML = '<svg width="26" height="26" viewBox="0 0 24 24"><path d="M4 2l15 11-7 1-4 7z" fill="#0f172a" stroke="#fff" stroke-width="1.6"/></svg>';
    cursor.style.cssText = "position:fixed;left:-60px;top:0;z-index:9999;pointer-events:none";
    document.documentElement.append(cursor);
    addEventListener("mousemove", (event) => Object.assign(cursor.style, { left: `${event.clientX / zoom}px`, top: `${event.clientY / zoom}px` }), true);
  });
}, ZOOM);

const wait = (ms) => page.waitForTimeout(ms);
const cues = [];
/** Shows a caption from now until the next one. `source` says what is on screen. */
const say = (text, source = `Live site: ${HOST}`) => cues.push({ at: Date.now(), text, source });
let mouse = { x: 960, y: 700 };
const point = async (locator) => {
  const y = await locator.evaluate((el) => {
    const box = el.getBoundingClientRect();
    if (box.top < 90 || box.bottom > innerHeight - 90) el.scrollIntoView({ behavior: "smooth", block: "center" });
    return box.top;
  });
  if (y < 90 || y > PAGE.height - 90) await wait(900);
  const box = await locator.boundingBox();
  const to = { x: box.x + Math.min(box.width / 2, 260), y: box.y + box.height / 2 };
  for (let i = 1; i <= 24; i += 1) {
    const eased = 1 - (1 - i / 24) ** 3;
    await page.mouse.move(mouse.x + (to.x - mouse.x) * eased, mouse.y + (to.y - mouse.y) * eased);
    await wait(14);
  }
  mouse = to;
};
const click = async (locator) => {
  await point(locator);
  await wait(250);
  await page.mouse.click(mouse.x, mouse.y);
};
const show = async (locator, block = "center") => {
  await locator.evaluate((el, at) => el.scrollIntoView({ behavior: "smooth", block: at }), block);
  await wait(900);
};
const button = (name) => page.getByRole("button", { name });

const frames = [];
await page.goto(`https://${HOST}`);
await page.evaluate(() => document.fonts.ready);
await page.screencast.start({ size: PAGE, quality: 95, onFrame: ({ data, timestamp }) => {
  const file = join(scratch, `f${String(frames.length).padStart(5, "0")}.jpg`);
  writeFileSync(file, data);
  frames.push({ file, timestamp });
} });

// 1. The live site.
say("Five people to pay. One CSV.");
await wait(1600);
await click(button("Load 5-person sample"));
await wait(2200);
say("The total and every fee are on screen before anything is sent.");
await show(page.getByTestId("you-send"));
await wait(3600);
say("Now a live call to MultiHopper's devnet. The key stays on our server.");
await wait(2400);
await click(button("Get a live quote"));
await page.getByTestId("live-quote").waitFor({ timeout: 30_000 });
const quote = await page.getByTestId("live-quote").innerText();
assert.match(quote, /4,437\.075 USDC[\s\S]*22\.075 USDC/);
await show(page.getByTestId("live-quote"));
say("MultiHopper answers with the same total, 4,437.075 USDC, and the same fee, 22.075 USDC.");
await wait(5200);
say("A sample payout, run in the browser. No wallet, and no money moves.");
await click(button(/^Run sample payout$/));
await page.locator('[data-testid="run-status"][data-status="delivered"]').waitFor();
await wait(1200);
say("Each person gets a receipt that shows only their own payment.");
await show(page.getByTestId("receipt"));
await wait(3000);
await click(button("Copy receipt"));
await page.locator('[data-check="copied"]').waitFor();
await wait(1500);
await click(button("Check this receipt"));
await page.getByText("Matches its hash code.").waitFor();
await wait(2200);
say("Change the amount in a copy, and the check fails.");
await click(button("Check an edited copy"));
await page.locator('[data-check="edited"]').waitFor();
await wait(3200);
say("Run the same file again, and all 5 payments are blocked.");
await click(button(/^Run the same file again$/));
await page.getByRole("alert").waitFor();
await show(page.getByRole("alert"));
await wait(3400);

say("If screening refuses a wallet, the payout stops. It never shows as paid.");
await page.reload();
await click(button("Load 5-person sample"));
await click(page.getByLabel("Screening refuses a wallet"));
await click(button(/^Run sample payout$/));
await page.locator('[data-testid="run-status"][data-status="screening_refused"]').waitFor();
await wait(800);
await show(page.getByTestId("receipt"));
await wait(3000);
say("Production volume is $0. Samples and devnet never count.");
await show(page.getByTestId("production-volume"));
await wait(3600);

// 2. Real output, as it arrives, in a page that looks like a terminal.
const terminal = (panes) => page.setContent(`<style>${FONTS}
  body{margin:0;height:900px;background:#0f172a;color:#e2e8f0;font:500 25px/1.5 Mono;display:flex;flex-direction:column}
  section{flex:1;padding:34px 64px;border-top:1px solid #334155;overflow:hidden}
  pre{margin:0;font:inherit;white-space:pre-wrap}b{color:#5eead4;font-weight:600}
</style>${Array.from({ length: panes }, () => "<section><pre></pre></section>").join("")}`);
const print = (pane, text, bold = false) => page.evaluate(([at, line, strong]) => {
  const target = document.querySelectorAll("pre")[at];
  const node = document.createElement(strong ? "b" : "span");
  node.textContent = `${line}\n`;
  target.append(node);
}, [pane, text, bold]);
// eslint-disable-next-line no-control-regex -- strips terminal colours
const plain = (text) => text.replace(/\u001b\[[0-9;]*m/g, "");
/** Copies a stream to a pane line by line. */
const follow = (stream, pane, seen) => {
  let rest = "";
  stream.setEncoding("utf8").on("data", (chunk) => {
    const lines = (rest + plain(chunk)).split("\n");
    rest = lines.pop();
    for (const line of lines) {
      seen.push(line);
      void print(pane, line);
    }
  });
};
const run = async (pane, command, args) => {
  await print(pane, `$ ${[command, ...args].join(" ")}`, true);
  const seen = [];
  const child = spawn(command, args, { cwd: root, env: { ...process.env, NO_COLOR: "1" }, stdio: ["ignore", "pipe", "pipe"] });
  follow(child.stdout, pane, seen);
  follow(child.stderr, pane, seen);
  assert.equal(await new Promise((resolve) => child.on("close", resolve)), 0, `${command} ${args.join(" ")} failed`);
  return seen.join("\n");
};

await terminal(1);
say("The test suite, from a fresh clone of the public repository.", "Real command output");
await wait(600);
const tests = await run(0, "make", ["test"]);
const passed = tests.match(/Tests\s+(\d+) passed \(\1\)/)?.[1];
assert.ok(passed, "the test run did not report every test as passed");
say(`${passed} tests passed, none skipped.`, "Real command output");
await wait(3600);

await terminal(2);
say("The live webhook receiver. Top: what we send. Bottom: the server's own log.", "Real command output");
await print(1, `$ vercel logs ${HOST} --json | jq -r '.message[:100]'`, true);
const logs = spawn("vercel", ["logs", HOST, "--json"], { stdio: ["ignore", "pipe", "ignore"] });
const jq = spawn("jq", ["-r", "--unbuffered", ".message[:100]"], { stdio: ["pipe", "pipe", "ignore"] });
logs.stdout.pipe(jq.stdin);
const served = [];
follow(jq.stdout, 1, served);
await wait(3500);
say("Forged signatures get 401. Correctly signed events get 200.", "Real command output");
await run(0, "make", ["webhook-check"]);
say("Next, an event we did not send: MultiHopper's devnet calls the receiver itself.", "Real command output");
for (let i = 0; i < 60 && !served.some((line) => line.includes("transfer.quote_created")); i += 1) await wait(1000);
assert.ok(served.some((line) => line.startsWith("webhook 200 transfer.quote_created")), "no real event arrived");
say("The last line is MultiHopper's own devnet event: signature checked, answered 200.", "Real command output");
await wait(5200);
logs.kill();
jq.kill();

await page.goto(`https://${HOST}`);
await page.evaluate(() => document.fonts.ready);
say(PREVIEW_SCOPE);
await wait(5200);
await page.screencast.stop();
const end = Date.now();

// 3. Captions, as pictures for the video and as an .srt file.
await page.setViewportSize({ width: 1920, height: 180 });
const start = cues[0].at;
for (const [i, { text, source }] of cues.entries()) {
  await page.setContent(`<style>${FONTS}body{margin:0;height:180px;background:#0b1220;color:#fff;text-align:center;font-family:Sans}
    small{display:block;padding-top:14px;font:500 20px/24px Mono;color:#94a3b8}p{margin:4px 60px 0;font-size:38px;line-height:46px;font-weight:600;text-wrap:balance}</style>
    <small></small><p></p>`);
  await page.evaluate(([line, from]) => {
    document.querySelector("p").textContent = line;
    document.querySelector("small").textContent = from;
  }, [text, source]);
  await page.evaluate(() => document.fonts.ready);
  assert.ok(await page.evaluate(() => document.querySelector("p").offsetHeight <= 92), `caption over two lines: ${text}`);
  await page.screenshot({ path: join(scratch, `c${i}.png`) });
}
await browser.close();

// Nothing is sped up. Only a pause in which the screen does not change is cut, to LONGEST_PAUSE.
const first = Math.max(0, frames.findLastIndex((frame) => frame.timestamp <= start));
const changes = [start, ...frames.slice(first + 1).map((frame) => frame.timestamp), ...cues.slice(1).map((cue) => cue.at), end].sort((a, b) => a - b);
const seconds = (time) => {
  let total = 0;
  for (let i = 1; i < changes.length && changes[i - 1] < time; i += 1) total += Math.min(Math.min(changes[i], time) - changes[i - 1], LONGEST_PAUSE);
  return total / 1000;
};
const length = seconds(end);
const until = (i) => seconds(cues[i + 1]?.at ?? end);
const clock = (seconds) => new Date(Math.round(seconds * 1000)).toISOString().slice(11, 23).replace(".", ",");
const name = "quietpay-v1-silent-1080p";
writeFileSync(join(out, `${name}.srt`), cues.map(({ at, text }, i) => `${i + 1}\n${clock(seconds(at))} --> ${clock(until(i))}\n${text}\n`).join("\n"));

// Each picture stays until the next one.
const list = (items) => items.map(({ file, hold }) => `file '${file}'\nduration ${hold.toFixed(3)}`).concat(`file '${items.at(-1).file}'`).join("\n");
const shown = frames.slice(first).map((frame, i, all) => ({ file: frame.file, hold: Math.max(0.001, seconds(all[i + 1]?.timestamp ?? end) - seconds(frame.timestamp)) }));
writeFileSync(join(scratch, "frames.txt"), list(shown));
writeFileSync(join(scratch, "captions.txt"), list(cues.map(({ at }, i) => ({ file: join(scratch, `c${i}.png`), hold: until(i) - seconds(at) }))));
const ffmpeg = (...args) => execFileSync("ffmpeg", ["-v", "error", "-y", ...args], { stdio: "inherit" });
const video = join(out, `${name}.mp4`);
ffmpeg("-f", "concat", "-safe", "0", "-i", join(scratch, "frames.txt"), "-f", "concat", "-safe", "0", "-i", join(scratch, "captions.txt"),
  "-filter_complex", "[0]fps=30,scale=1920:900,format=yuv420p[a];[1]fps=30,scale=1920:180,format=yuv420p[b];[a][b]vstack[v]", "-map", "[v]",
  "-t", length.toFixed(2), "-c:v", "libx264", "-preset", "slow", "-crf", "20", "-map_metadata", "-1", "-movflags", "+faststart", "-an", video);

// 4. Nine moments, each late in its caption.
const picks = [0, 1, 3, 5, 6, 7, 8, 11, 15].map((i) => seconds(cues[i].at) * 0.2 + until(i) * 0.8);
picks.forEach((time, i) => ffmpeg("-ss", time.toFixed(2), "-i", video, "-frames:v", "1", "-vf", "scale=960:-1", join(scratch, `s${i}.png`)));
ffmpeg("-i", join(scratch, "s%d.png"), "-vf", "tile=3x3:padding=12:margin=12:color=0x94a3b8", "-frames:v", "1", join(out, "contact-sheet.png"));
rmSync(scratch, { recursive: true });
console.log(`demo: ${length.toFixed(1)} seconds, ${cues.length} captions, wrote docs/demo`);
