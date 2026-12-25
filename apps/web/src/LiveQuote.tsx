import { type Cluster, type HostedQuote, formatUsdc } from "@quietpay/payout-core";
import { useState } from "react";

/** To 4 decimals. A cost rounds up and a refund rounds down, so neither looks better than it is. */
function sol(lamports: string, round: "up" | "down"): string {
  const units = (BigInt(lamports) + (round === "up" ? 99_999n : 0n)) / 100_000n;
  return `${units / 10_000n}.${(units % 10_000n).toString().padStart(4, "0")} SOL`;
}

/** Asks our server, which holds the key. Only the total and the number of people leave the browser. */
export function LiveQuote({ totalRaw, people, cluster }: { totalRaw: bigint; people: number; cluster: Cluster }) {
  const [quote, setQuote] = useState<HostedQuote | null>(null);
  const [state, setState] = useState<"idle" | "asking" | "failed">("idle");
  const isMainnet = cluster === "mainnet-beta";
  const networkName = isMainnet ? "mainnet" : "devnet";

  const ask = async () => {
    setState("asking");
    try {
      const response = await fetch(`/api/quote?amount=${totalRaw}&people=${people}`);
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      setQuote((await response.json()) as HostedQuote);
      setState("idle");
    } catch {
      setQuote(null);
      setState("failed");
    }
  };

  return (
    <div className="live">
      <div className="live-head">
        <strong>Check with MultiHopper {networkName}</strong>
        <button type="button" className="secondary" disabled={state === "asking"} onClick={() => void ask()}>
          {state === "asking" ? "Asking" : quote ? "Ask again" : "Get a live quote"}
        </button>
      </div>
      <div aria-live="polite">
        {quote && (
          <div data-testid="live-quote">
            <dl>
              <div>
                <dt>You send</dt>
                <dd>{formatUsdc(BigInt(quote.payerSendsRaw))} USDC</dd>
              </div>
              <div>
                <dt>Routing fee in that</dt>
                <dd>{formatUsdc(BigInt(quote.feeRaw))} USDC</dd>
              </div>
              <div>
                <dt>SOL needed up front</dt>
                <dd>{sol(quote.solUpFrontLamports, "up")}</dd>
              </div>
              <div>
                <dt>Of that, refundable</dt>
                <dd>{sol(quote.solRefundableLamports, "down")}</dd>
              </div>
            </dl>
            <p className="note">
              Answered {quote.quotedAt.slice(0, 16).replace("T", " ")} UTC{" "}
              {quote.network === "mainnet-beta" ? "on Solana mainnet-beta" : "on the test network"}. No transfer was created. The SOL is for
              MultiHopper&apos;s v1 route, which sets aside more than the single v2 payment QuietPay uses.
            </p>
          </div>
        )}
        {state === "failed" && <p className="failed">No answer from MultiHopper {networkName}. Try again in a minute.</p>}
      </div>
    </div>
  );
}
