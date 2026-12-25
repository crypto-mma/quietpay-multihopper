import type { SolanaDepositTransaction } from "@quietpay/payout-core";

export interface SolanaPublicKeyLike {
  toBase58?: () => string;
  toString: () => string;
}

export interface SolanaWalletProvider {
  isPhantom?: boolean;
  publicKey?: SolanaPublicKeyLike | null;
  connect: (options?: { onlyIfTrusted?: boolean }) => Promise<{ publicKey?: SolanaPublicKeyLike } | undefined>;
  disconnect?: () => Promise<void>;
  signAndSendTransaction?: (
    transaction: SolanaDepositTransaction,
    options?: { skipPreflight?: boolean; preflightCommitment?: string },
  ) => Promise<{ signature: string } | string>;
  request?: (payload: { method: string; params?: Record<string, unknown> }) => Promise<{ signature?: string } | string>;
}

export interface DetectedWallet {
  name: string;
  provider: SolanaWalletProvider;
}

interface SolanaWindow extends Window {
  phantom?: { solana?: SolanaWalletProvider };
  solana?: SolanaWalletProvider;
}

/** Detects Phantom first, then any injected Solana provider on `window.solana`. */
export function detectSolanaWallet(): DetectedWallet | null {
  if (typeof window === "undefined") return null;
  const host = window as SolanaWindow;
  if (host.phantom?.solana) return { name: "Phantom", provider: host.phantom.solana };
  if (host.solana) return { name: host.solana.isPhantom ? "Phantom" : "Solana wallet", provider: host.solana };
  return null;
}

function readPublicKey(key: SolanaPublicKeyLike | null | undefined): string | null {
  if (!key) return null;
  const text = typeof key.toBase58 === "function" ? key.toBase58() : key.toString();
  return text.trim() === "" ? null : text.trim();
}

export async function connectSolanaWallet(provider: SolanaWalletProvider): Promise<string> {
  const result = await provider.connect();
  const address = readPublicKey(result?.publicKey ?? provider.publicKey);
  if (!address) throw new Error("Wallet connected without returning a Solana public key.");
  return address;
}

export async function disconnectSolanaWallet(provider: SolanaWalletProvider): Promise<void> {
  if (typeof provider.disconnect === "function") await provider.disconnect();
}

/** Asks the connected Solana wallet to sign and broadcast one unsigned v0 deposit transaction. */
export async function signAndSendDepositTx(
  provider: SolanaWalletProvider,
  transaction: SolanaDepositTransaction,
): Promise<{ signature: string }> {
  if (typeof provider.signAndSendTransaction === "function") {
    const sent = await provider.signAndSendTransaction(transaction, { preflightCommitment: "confirmed" });
    const signature = typeof sent === "string" ? sent : sent.signature;
    if (!signature) throw new Error("Wallet did not return a transaction signature.");
    return { signature };
  }
  if (typeof provider.request === "function") {
    const sent = await provider.request({
      method: "signAndSendTransaction",
      params: { message: transaction.toBase58(), options: { preflightCommitment: "confirmed" } },
    });
    const signature = typeof sent === "string" ? sent : sent.signature;
    if (!signature) throw new Error("Wallet did not return a transaction signature.");
    return { signature };
  }
  throw new Error("This wallet does not support signAndSendTransaction.");
}
