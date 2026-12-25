import {
  type HostedBlockhashResponse,
  type HostedConfig,
  type HostedPayoutResponse,
  type HostedPayoutStatusResponse,
  type PayoutRow,
  buildMultiHopperDepositTx,
  formatUsdc,
  shortAddress,
} from "@quietpay/payout-core";
import { useState } from "react";
import {
  type DetectedWallet,
  connectSolanaWallet,
  detectSolanaWallet,
  disconnectSolanaWallet,
  signAndSendDepositTx,
} from "./wallet.ts";

interface Props {
  config: HostedConfig;
  rows: readonly PayoutRow[];
}

function solUp(lamports: string): string {
  const units = (BigInt(lamports) + 99_999n) / 100_000n;
  return `${units / 10_000n}.${(units % 10_000n).toString().padStart(4, "0")} SOL`;
}

async function batchIdempotencyKey(payer: string, rows: readonly PayoutRow[], attempt: number): Promise<string> {
  const payload = JSON.stringify([payer, rows.map((row) => [row.wallet, row.amountRaw.toString()]), attempt]);
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(payload)));
  const hex = Array.from(digest, (byte) => byte.toString(16).padStart(2, "0")).join("");
  return `qp-main-${hex.slice(0, 32)}`;
}

async function readErrorMessage(response: Response, fallback: string): Promise<string> {
  try {
    const body = (await response.json()) as { error?: unknown };
    if (typeof body.error === "string" && body.error.trim() !== "") return body.error;
  } catch {
    // Non-JSON proxy or network error.
  }
  return fallback;
}

export function MainnetPanel({ config, rows }: Props) {
  const [detected, setDetected] = useState<DetectedWallet | null>(() => detectSolanaWallet());
  const [payer, setPayer] = useState<string | null>(null);
  const [attempt, setAttempt] = useState(1);
  const [payout, setPayout] = useState<HostedPayoutResponse | null>(null);
  const [status, setStatus] = useState<HostedPayoutStatusResponse | null>(null);
  const [signature, setSignature] = useState<string | null>(null);
  const [busy, setBusy] = useState<"connect" | "create" | "blockhash" | "sign" | "status" | null>(null);
  const [error, setError] = useState<string | null>(null);

  const selfDealing = payer !== null && rows.some((row) => row.wallet === payer);

  const connect = async () => {
    setError(null);
    const wallet = detectSolanaWallet();
    setDetected(wallet);
    if (!wallet) {
      setError("Phantom or a Solana wallet extension was not found in this browser.");
      return;
    }
    setBusy("connect");
    try {
      const address = await connectSolanaWallet(wallet.provider);
      setPayer(address);
      setPayout(null);
      setStatus(null);
      setSignature(null);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Could not connect wallet.");
    } finally {
      setBusy(null);
    }
  };

  const disconnect = async () => {
    setError(null);
    if (detected) {
      try {
        await disconnectSolanaWallet(detected.provider);
      } catch {
        // Ignore provider disconnect errors.
      }
    }
    setPayer(null);
    setPayout(null);
    setStatus(null);
    setSignature(null);
  };

  const createRequest = async () => {
    if (!payer || selfDealing) return;
    setError(null);
    setBusy("create");
    try {
      const idempotencyKey = await batchIdempotencyKey(payer, rows, attempt);
      const response = await fetch("/api/payouts", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          payer,
          hopCount: 3,
          idempotencyKey,
          destinations: rows.map((row) => ({ address: row.wallet, amount: row.amountRaw.toString() })),
        }),
      });
      if (!response.ok) {
        throw new Error(await readErrorMessage(response, "Could not create a mainnet deposit request."));
      }
      const created = (await response.json()) as HostedPayoutResponse;
      setPayout(created);
      setStatus(null);
      setSignature(null);
      setAttempt((value) => value + 1);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Could not create a mainnet deposit request.");
    } finally {
      setBusy(null);
    }
  };

  const refreshBlockhash = async () => {
    if (!payout) return;
    setError(null);
    setBusy("blockhash");
    try {
      const response = await fetch("/api/payouts?blockhash=1");
      if (!response.ok) throw new Error(await readErrorMessage(response, "Could not refresh the blockhash."));
      const fresh = (await response.json()) as HostedBlockhashResponse;
      setPayout({ ...payout, recentBlockhash: fresh.recentBlockhash, lastValidBlockHeight: fresh.lastValidBlockHeight });
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Could not refresh the blockhash.");
    } finally {
      setBusy(null);
    }
  };

  const signAndSend = async () => {
    if (!payer || !payout) return;
    const wallet = detected ?? detectSolanaWallet();
    if (!wallet) {
      setError("Connect Phantom or a Solana wallet before signing.");
      return;
    }
    setError(null);
    setBusy("sign");
    try {
      const tx = await buildMultiHopperDepositTx({
        payer,
        depositAddress: payout.payment.address,
        depositTokenAccount: payout.payment.tokenAccount,
        usdcMint: config.usdcMint,
        usdcAmountRaw: BigInt(payout.payment.amount),
        solAmountLamports: BigInt(payout.payment.solAmount),
        recentBlockhash: payout.recentBlockhash,
      });
      const result = await signAndSendDepositTx(wallet.provider, tx);
      setSignature(result.signature);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Wallet signing was cancelled or failed.");
    } finally {
      setBusy(null);
    }
  };

  const checkStatus = async () => {
    if (!payout) return;
    setError(null);
    setBusy("status");
    try {
      const response = await fetch(`/api/payouts?transferId=${encodeURIComponent(payout.transferId)}`);
      if (!response.ok) throw new Error(await readErrorMessage(response, "Could not read transfer status."));
      setStatus((await response.json()) as HostedPayoutStatusResponse);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Could not read transfer status.");
    } finally {
      setBusy(null);
    }
  };

  return (
    <div className="mainnet" data-testid="mainnet-panel">
      <div className="mainnet-head">
        <div>
          <strong>Mainnet-beta deposit via Phantom</strong>
          <p className="note">Real Solana mainnet USDC and SOL move once signed. CSV names and purposes stay in this browser.</p>
        </div>
        {payer ? (
          <div className="wallet-pill">
            <span className="mono" data-testid="connected-wallet">
              {shortAddress(payer)}
            </span>
            <button type="button" className="link" disabled={busy !== null} onClick={() => void disconnect()}>
              Disconnect
            </button>
          </div>
        ) : (
          <button type="button" className="secondary" disabled={busy !== null} onClick={() => void connect()}>
            {busy === "connect" ? "Connecting" : "Connect Phantom"}
          </button>
        )}
      </div>

      {selfDealing && (
        <p className="failed" role="alert" data-testid="self-dealing-alert">
          Self-dealing blocked: the connected wallet is listed as a recipient in this CSV.
        </p>
      )}

      {payer && !selfDealing && !payout && (
        <div className="mainnet-actions">
          <button type="button" className="primary wide" disabled={busy !== null} onClick={() => void createRequest()}>
            {busy === "create" ? "Creating mainnet deposit request" : "Create mainnet deposit request"}
          </button>
        </div>
      )}

      {payout && (
        <div className="deposit-box" data-testid="mainnet-deposit">
          <dl>
            <div>
              <dt>Transfer ID</dt>
              <dd className="mono break">{payout.transferId}</dd>
            </div>
            <div>
              <dt>Deposit address</dt>
              <dd className="mono break">{payout.payment.address}</dd>
            </div>
            <div>
              <dt>Deposit USDC</dt>
              <dd className="mono">{formatUsdc(BigInt(payout.payment.amount))} USDC</dd>
            </div>
            <div>
              <dt>Deposit SOL (fees)</dt>
              <dd className="mono">{solUp(payout.payment.solAmount)}</dd>
            </div>
            <div>
              <dt>Pay by</dt>
              <dd className="mono">{payout.payment.payBy.slice(0, 16).replace("T", " ")} UTC</dd>
            </div>
          </dl>

          {!signature && (
            <div className="deposit-actions">
              <button type="button" className="primary" disabled={busy !== null} onClick={() => void signAndSend()}>
                {busy === "sign" ? "Waiting for Phantom" : "Sign and send mainnet deposit"}
              </button>
              <button type="button" className="secondary" disabled={busy !== null} onClick={() => void refreshBlockhash()}>
                {busy === "blockhash" ? "Refreshing" : "Refresh blockhash"}
              </button>
            </div>
          )}

          {signature && (
            <div className="sig-box" data-testid="mainnet-signature">
              <p>
                <strong>Deposit broadcast to Solana mainnet-beta.</strong>
              </p>
              <p className="mono break">{signature}</p>
              <a href={`https://solscan.io/tx/${encodeURIComponent(signature)}`} target="_blank" rel="noreferrer">
                View on Solscan
              </a>
            </div>
          )}

          <div className="deposit-actions">
            <button type="button" className="secondary" disabled={busy !== null} onClick={() => void checkStatus()}>
              {busy === "status" ? "Checking status" : "Check transfer status"}
            </button>
          </div>

          {status && (
            <div className="mainnet-status" data-testid="mainnet-status" data-tone={status.tone} role="status">
              <p>
                <strong>{status.label}.</strong> {status.detail}
              </p>
              {status.payouts && (
                <p className="note">
                  Payout progress: {status.payouts.paid} of {status.payouts.total} paid.
                </p>
              )}
            </div>
          )}
        </div>
      )}

      {error && (
        <p className="failed" role="alert">
          {error}
        </p>
      )}
    </div>
  );
}
