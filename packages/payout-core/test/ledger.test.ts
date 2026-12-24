import * as fs from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Ledger } from "../src/server/index.ts";
import { batchOf, describeBatchStore } from "./batch-store.contract.ts";
import { SlowStore } from "./slow-store.ts";

vi.mock("node:fs", async (original) => {
  const real = await original<typeof fs>();
  return { ...real, appendFileSync: vi.fn(real.appendFileSync) };
});

let dir: string;
let path: string;
beforeEach(() => {
  dir = fs.mkdtempSync(join(tmpdir(), "quietpay-ledger-"));
  path = join(dir, "ledger.jsonl");
});
afterEach(() => {
  fs.rmSync(dir, { recursive: true });
});

describe("batch store: memory", () => describeBatchStore(() => new Ledger()));
describe("batch store: JSON Lines file", () => describeBatchStore(() => new Ledger(path)));
describe("batch store: slow, like a hosted database", () => describeBatchStore(() => new SlowStore()));

describe("JSON Lines file after a crash", () => {
  const first = batchOf("qp-1", ["a"]);
  const second = batchOf("qp-2", ["Zoë"]);
  const reopen = () => new Ledger(path);

  async function writeBoth(): Promise<Buffer> {
    const ledger = reopen();
    await ledger.reserve(first);
    await ledger.reserve(second);
    return fs.readFileSync(path);
  }

  it("starts from any torn last line, keeps the rest and goes on writing", async () => {
    const whole = await writeBoth();
    const lineStart = whole.indexOf(10) + 1;
    // Every possible cut inside the second line, including one inside a two-byte letter.
    for (let cut = lineStart + 1; cut < whole.length - 1; cut += 1) {
      fs.writeFileSync(path, whole.subarray(0, cut));
      expect(await reopen().batches()).toEqual([first]);
    }
    await reopen().reserve(second);
    expect(await reopen().batches()).toEqual([first, second]);
    // Hundreds of cuts, each with its own disk sync, take 4 to 5 seconds on a laptop.
  }, 30_000);

  it("sets the torn bytes aside instead of deleting them", async () => {
    const whole = await writeBoth();
    fs.writeFileSync(path, whole.subarray(0, whole.length - 20));
    reopen();
    const torn = whole.subarray(whole.indexOf(10) + 1, whole.length - 20).toString();
    expect(fs.readFileSync(`${path}.torn`, "utf8")).toBe(`${torn}\n`);
    expect(fs.statSync(`${path}.torn`).mode & 0o777).toBe(0o600);
  });

  it("keeps a last line that only lost its newline", async () => {
    const whole = await writeBoth();
    fs.writeFileSync(path, whole.subarray(0, whole.length - 1));
    expect(await reopen().batches()).toEqual([first, second]);
    expect(fs.readFileSync(path)).toEqual(whole);
    expect(fs.existsSync(`${path}.torn`)).toBe(false);
  });

  it.each(["{broken", "{}", "null"])("refuses to start when an earlier line is %s, and names the line only", async (bad) => {
    const [, line] = (await writeBoth()).toString().split("\n");
    fs.writeFileSync(path, `${bad}\n${line}\n`);
    expect(reopen).toThrow(/damaged at line 1\. Restore it from a backup\.$/);
  });

  it("removes half a line when the disk is full, and does not report the batch as saved", async () => {
    const ledger = reopen();
    await ledger.reserve(first);
    const { appendFileSync } = await vi.importActual<typeof fs>("node:fs");
    vi.mocked(fs.appendFileSync).mockImplementationOnce((file, data) => {
      appendFileSync(file, String(data).slice(0, 40));
      throw new Error("ENOSPC");
    });
    await expect(ledger.reserve(second)).rejects.toThrow("ENOSPC");
    expect(await ledger.batches()).toEqual([first]);
    await ledger.reserve(second);
    expect(await reopen().batches()).toEqual([first, second]);
  });
});
