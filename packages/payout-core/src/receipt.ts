import type { PayoutRow } from "./csv.ts";
import { formatUsdc } from "./money.ts";
import { describeStatus, isPaid, type PayoutStatus } from "./status.ts";

/**
 * A receipt covers one recipient only: no other names, no batch total, no head count.
 * The code is a plain SHA-256 of the contents with no key. It catches a copy whose fields no longer
 * fit its code, but anyone can edit a receipt and compute a new code, so it is not a signature.
 * On-chain settlement (`payoutSignature`) is the payment proof.
 */
export interface ReceiptBody {
  version: 1;
  mode: "sample" | "devnet" | "production";
  /** Only a delivered payout gets a payment receipt. Everything else is a status notice. */
  kind: "payment_receipt" | "status_notice";
  externalId: string;
  recipient: string;
  purpose: string;
  wallet: string;
  amountUsdc: string;
  status: PayoutStatus;
  statusLabel: string;
  transferId: string | null;
  /** Finalized on-chain payout transaction. v2 reads return counts only, so this stays null until it is matched. */
  payoutSignature: string | null;
  /** The same transaction on Solscan. */
  payoutUrl: string | null;
  updatedAt: string;
}

export interface Receipt extends ReceiptBody {
  code: string;
}

export interface ReceiptInput {
  row: PayoutRow;
  mode: ReceiptBody["mode"];
  status: PayoutStatus;
  transferId: string | null;
  payoutSignature?: string | null;
  updatedAt: string;
}

function solscanUrl(signature: string, mode: ReceiptBody["mode"]): string | null {
  if (mode === "sample") return null;
  return `https://solscan.io/tx/${encodeURIComponent(signature)}${mode === "devnet" ? "?cluster=devnet" : ""}`;
}

async function codeFor(body: ReceiptBody): Promise<string> {
  const canonical = JSON.stringify(Object.entries(body).sort(([a], [b]) => (a < b ? -1 : 1)));
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(canonical));
  const hex = Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0")).join("");
  return `QP-${(hex.slice(0, 32).toUpperCase().match(/.{8}/g) ?? []).join("-")}`;
}

export async function issueReceipt(input: ReceiptInput): Promise<Receipt> {
  const { row, status } = input;
  const payoutSignature = isPaid(status) ? (input.payoutSignature ?? null) : null;
  const body: ReceiptBody = {
    version: 1,
    mode: input.mode,
    kind: isPaid(status) ? "payment_receipt" : "status_notice",
    externalId: row.externalId,
    recipient: row.name,
    purpose: row.purpose,
    wallet: row.wallet,
    amountUsdc: formatUsdc(row.amountRaw),
    status,
    statusLabel: describeStatus(status).label,
    transferId: input.transferId,
    payoutSignature,
    payoutUrl: payoutSignature === null ? null : solscanUrl(payoutSignature, input.mode),
    updatedAt: input.updatedAt,
  };
  return { ...body, code: await codeFor(body) };
}

/** The receipt as plain text, to paste into a message to the one person it is about. */
export function receiptText(receipt: Receipt): string {
  const title = receipt.kind === "payment_receipt" ? "payment receipt" : "payout notice";
  const mode = { sample: " (sample, no money moved)", devnet: " (devnet test, no real money)", production: "" }[receipt.mode];
  return [
    `QuietPay ${title}${mode}`,
    `To: ${receipt.recipient}`,
    `Amount: ${receipt.amountUsdc} USDC`,
    `Status: ${receipt.statusLabel}`,
    `For: ${receipt.purpose}`,
    `Wallet: ${receipt.wallet}`,
    `Reference: ${receipt.externalId}`,
    `On-chain payment: ${receipt.payoutUrl ?? "none recorded"}`,
    `Receipt code: ${receipt.code}`,
  ].join("\n");
}

export async function verifyReceipt(receipt: Receipt): Promise<boolean> {
  const { code, ...body } = receipt;
  return code === (await codeFor(body));
}
