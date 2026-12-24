import { isPayableWallet, isSolanaAddress } from "./address.ts";
import { formatUsdc, parseUsdc, sum } from "./money.ts";

export const MAX_RECIPIENTS = 20;
export const ID_PATTERN = /^[A-Za-z0-9._-]{1,64}$/;
export const MAX_LENGTH = { name: 80, purpose: 120 } as const;
export const CSV_COLUMNS = ["external_id", "name", "purpose", "wallet", "amount_usdc"] as const;
type Column = (typeof CSV_COLUMNS)[number];

export interface PayoutRow {
  externalId: string;
  name: string;
  purpose: string;
  wallet: string;
  amountRaw: bigint;
}

export interface BatchLimits {
  maxRecipients: number;
  maxPerPayoutRaw: bigint;
  maxBatchRaw: bigint;
}

export const DEFAULT_LIMITS: BatchLimits = {
  maxRecipients: MAX_RECIPIENTS,
  maxPerPayoutRaw: 10_000_000_000n,
  maxBatchRaw: 50_000_000_000n,
};

export type IssueCode =
  | "empty_file"
  | "malformed_csv"
  | "missing_column"
  | "missing_value"
  | "too_long"
  | "bad_external_id"
  | "duplicate_external_id"
  | "already_paid"
  | "bad_wallet"
  | "duplicate_wallet"
  | "bad_amount"
  | "over_payout_limit"
  | "over_batch_limit"
  | "too_many_recipients";

export interface BatchIssue {
  code: IssueCode;
  /** 1-based line in the file, or null when the issue concerns the whole batch. */
  line: number | null;
  message: string;
}

export interface BatchResult {
  ok: boolean;
  rows: PayoutRow[];
  totalRaw: bigint;
  issues: BatchIssue[];
}

interface CsvRecord {
  line: number;
  cells: string[];
}

/** RFC 4180 reader: quoted cells, doubled quotes, CRLF and a leading byte order mark. */
export function readCsv(text: string): CsvRecord[] | null {
  const source = text.replace(/^\uFEFF/, "");
  const records: CsvRecord[] = [];
  let cells: string[] = [];
  let cell = "";
  let quoted = false;
  let line = 1;
  let startLine = 1;

  const endRecord = () => {
    cells.push(cell.trim());
    if (cells.some((value) => value !== "")) records.push({ line: startLine, cells });
    cells = [];
    cell = "";
  };

  for (let i = 0; i < source.length; i += 1) {
    const char = source.charAt(i);
    if (char === "\n") line += 1;
    if (quoted) {
      if (char !== '"') cell += char;
      else if (source[i + 1] === '"') {
        cell += '"';
        i += 1;
      } else quoted = false;
    } else if (char === '"' && cell.trim() === "") {
      cell = "";
      quoted = true;
    } else if (char === ",") {
      cells.push(cell.trim());
      cell = "";
    } else if (char === "\n") {
      endRecord();
      startLine = line;
    } else if (char !== "\r") cell += char;
  }
  if (quoted) return null;
  endRecord();
  return records;
}

function failed(code: IssueCode, message: string): BatchResult {
  return { ok: false, rows: [], totalRaw: 0n, issues: [{ code, line: null, message }] };
}

/**
 * Turns a CSV into a payable batch. `isAlreadyPaid` is the ledger lookup that stops an
 * external_id from an earlier batch being paid again.
 */
export function parseBatch(
  text: string,
  limits: BatchLimits = DEFAULT_LIMITS,
  isAlreadyPaid: (externalId: string) => boolean = () => false,
): BatchResult {
  const records = readCsv(text);
  if (records === null) return failed("malformed_csv", "A quoted cell is never closed.");
  const [header, ...body] = records;
  if (!header || body.length === 0) return failed("empty_file", "The file has no payout rows.");

  const names = header.cells.map((name) => name.toLowerCase());
  const missing = CSV_COLUMNS.filter((column) => !names.includes(column));
  if (missing.length > 0) return failed("missing_column", `Missing column: ${missing.join(", ")}.`);

  const issues: BatchIssue[] = [];
  const rows: PayoutRow[] = [];
  const seenIds = new Map<string, number>();
  const seenWallets = new Map<string, number>();

  for (const { line, cells } of body) {
    const read = (column: Column) => cells[names.indexOf(column)] ?? "";
    const report = (code: IssueCode, message: string) => issues.push({ code, line, message });

    if (cells.length !== names.length) {
      report("malformed_csv", `Expected ${names.length} cells, found ${cells.length}. Quote amounts that contain a comma.`);
      continue;
    }
    const empty = CSV_COLUMNS.filter((column) => read(column) === "");
    if (empty.length > 0) {
      report("missing_value", `Fill in ${empty.join(", ")}.`);
      continue;
    }

    const long = (["name", "purpose"] as const).filter((column) => read(column).length > MAX_LENGTH[column]);
    if (long.length > 0) {
      report("too_long", `Shorten ${long.map((column) => `${column} to ${MAX_LENGTH[column]}`).join(" and ")} characters.`);
    }

    const externalId = read("external_id");
    if (!ID_PATTERN.test(externalId)) {
      report("bad_external_id", "Use up to 64 letters, digits, dots, dashes or underscores in external_id.");
    }
    const firstIdLine = seenIds.get(externalId);
    if (firstIdLine !== undefined) {
      report("duplicate_external_id", `${externalId} is already on line ${firstIdLine}.`);
    } else {
      seenIds.set(externalId, line);
      if (isAlreadyPaid(externalId)) {
        report("already_paid", `${externalId} belongs to an earlier payout. It will not be sent twice.`);
      }
    }

    const wallet = read("wallet");
    const firstWalletLine = seenWallets.get(wallet);
    if (!isPayableWallet(wallet)) {
      report(
        "bad_wallet",
        isSolanaAddress(wallet) ? "This is a token account, multisig or program address, not a personal wallet." : "This is not a Solana wallet address.",
      );
    } else if (firstWalletLine !== undefined) {
      report("duplicate_wallet", `The same wallet is on line ${firstWalletLine}. Combine the two rows.`);
    } else seenWallets.set(wallet, line);

    const amountRaw = parseUsdc(read("amount_usdc"));
    if (amountRaw === null || amountRaw === 0n) {
      report("bad_amount", "Enter a USDC amount above zero with at most 6 decimals.");
      continue;
    }
    if (amountRaw > limits.maxPerPayoutRaw) {
      report("over_payout_limit", `Above the ${formatUsdc(limits.maxPerPayoutRaw)} USDC limit for one person.`);
    }
    rows.push({ externalId, name: read("name"), purpose: read("purpose"), wallet, amountRaw });
  }

  const totalRaw = sum(rows.map((row) => row.amountRaw));
  if (body.length > limits.maxRecipients) {
    issues.push({
      code: "too_many_recipients",
      line: null,
      message: `${body.length} people in this file. One payout covers up to ${limits.maxRecipients}.`,
    });
  }
  if (totalRaw > limits.maxBatchRaw) {
    issues.push({
      code: "over_batch_limit",
      line: null,
      message: `The total is above the ${formatUsdc(limits.maxBatchRaw)} USDC limit for one payout.`,
    });
  }
  return { ok: issues.length === 0, rows, totalRaw, issues };
}
