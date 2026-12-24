import {
  type PayoutRow, type Receipt, describeStatus, formatUsdc, isPaid, isTerminal, issueReceipt, receiptText, shortAddress, verifyReceipt,
} from "@quietpay/payout-core";
import { useEffect, useState } from "react";
import type { SampleBatch } from "./sample-run.ts";

type Check = "none" | "match" | "edited" | "copied" | "copy_failed";

export function ReceiptPanel({ row, batch }: { row: PayoutRow; batch: SampleBatch | undefined }) {
  const [receipt, setReceipt] = useState<Receipt | null>(null);
  const [check, setCheck] = useState<Check>("none");
  const status = batch?.status ?? "awaiting_payment";
  const { label, tone } = describeStatus(status);
  const paid = isPaid(status);

  useEffect(() => {
    if (!batch || !isTerminal(batch.status)) return;
    let live = true;
    void issueReceipt({ row, mode: "sample", status: batch.status, transferId: null, updatedAt: batch.updatedAt }).then((issued) => {
      if (live) setReceipt(issued);
    });
    return () => {
      live = false;
    };
  }, [row, batch]);

  const verify = async (copy: Receipt) => setCheck((await verifyReceipt(copy)) ? "match" : "edited");
  const copy = async (issued: Receipt) => {
    try {
      await navigator.clipboard.writeText(receiptText(issued));
      setCheck("copied");
    } catch {
      setCheck("copy_failed");
    }
  };

  return (
    <section className="receipt-wrap" aria-labelledby="receipt-title">
      <h2 id="receipt-title">Receipt for {row.name}</h2>
      <article className="receipt" data-testid="receipt" data-status={status}>
        <div className="receipt-top">
          <span>{paid ? "Payment receipt" : "Payout notice"}</span>
          <span className="sample">Sample, no money moved</span>
        </div>
        <p className="receipt-amount" data-paid={paid}>
          {formatUsdc(row.amountRaw)} <small>USDC</small>
        </p>
        <p className="receipt-status" data-tone={tone}>
          {label}
        </p>
        <dl>
          <div>
            <dt>For</dt>
            <dd>{row.purpose}</dd>
          </div>
          <div>
            <dt>Wallet</dt>
            <dd className="mono">{shortAddress(row.wallet)}</dd>
          </div>
          <div>
            <dt>Reference</dt>
            <dd className="mono">{row.externalId}</dd>
          </div>
          <div>
            <dt>On-chain payment</dt>
            <dd>None in a sample</dd>
          </div>
          <div>
            <dt>Receipt code</dt>
            <dd className="mono code">{receipt?.code ?? "Issued when the payout closes"}</dd>
          </div>
        </dl>
        {receipt && (
          <div className="receipt-actions">
            <button type="button" className="secondary" onClick={() => void copy(receipt)}>
              Copy receipt
            </button>
            <button type="button" className="secondary" onClick={() => void verify(receipt)}>
              Check this receipt
            </button>
            <button type="button" className="secondary" onClick={() => void verify({ ...receipt, amountUsdc: "9,999.00" })}>
              Check an edited copy
            </button>
            <p role="status" data-check={check}>
              {check === "match" && "Matches its hash code. On-chain settlement is the payment proof."}
              {check === "edited" && "Does not match. The amount in this copy was changed to 9,999.00."}
              {check === "copied" && "Copied. Paste it into a message to this person."}
              {check === "copy_failed" && "Not copied. Your browser blocked the clipboard."}
            </p>
          </div>
        )}
      </article>
      <p className="note">Each receipt shows one person&apos;s payment and nothing about the others. The code is a plain hash that anyone can recompute, so it catches mismatches, not forgery.</p>
    </section>
  );
}
