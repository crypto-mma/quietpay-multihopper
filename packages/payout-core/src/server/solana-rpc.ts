/** The two read-only Solana JSON-RPC calls payout matching needs. Works with any RPC provider. */

export interface SignatureInfo {
  signature: string;
  err: unknown;
  /** Unix seconds. */
  blockTime?: number | null;
}

interface TokenBalance {
  accountIndex: number;
  mint: string;
  uiTokenAmount: { amount: string };
}

/** The fields we read from a `jsonParsed` transaction. */
export interface ParsedTransaction {
  blockTime?: number | null;
  meta: { err: unknown; preTokenBalances?: TokenBalance[] | null; postTokenBalances?: TokenBalance[] | null } | null;
  transaction: { message: { accountKeys: { pubkey: string }[] } };
}

export interface SolanaRpcOptions {
  /** May contain the provider's key, so it never appears in an error. */
  url: string;
  timeoutMs?: number;
  sleep?: (ms: number) => Promise<void>;
}

const MAX_ATTEMPTS = 4;

export class SolanaRpc {
  readonly #options: SolanaRpcOptions;

  constructor(options: SolanaRpcOptions) {
    this.#options = options;
  }

  /** Newest first, finalized only. `before` continues after the last signature of a full page. */
  getSignaturesForAddress(address: string, page: { limit: number; before?: string }): Promise<SignatureInfo[]> {
    return this.#call("getSignaturesForAddress", [address, { ...page, commitment: "finalized" }]);
  }

  /** What web3.js calls getParsedTransaction. Null when the transaction is not finalized. */
  getParsedTransaction(signature: string): Promise<ParsedTransaction | null> {
    const config = { encoding: "jsonParsed", commitment: "finalized", maxSupportedTransactionVersion: 0 };
    return this.#call("getTransaction", [signature, config]);
  }

  /** Latest confirmed blockhash for building an unsigned Solana deposit transaction. */
  async getLatestBlockhash(): Promise<{ blockhash: string; lastValidBlockHeight: number }> {
    const { value } = await this.#call<{ value: { blockhash: string; lastValidBlockHeight: number } }>("getLatestBlockhash", [
      { commitment: "confirmed" },
    ]);
    return value;
  }

  async #call<T>(method: string, params: unknown[]): Promise<T> {
    const { url, timeoutMs = 15_000, sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms)) } = this.#options;
    for (let attempt = 1; ; attempt += 1) {
      let problem: string;
      let retryable = true;
      try {
        const response = await fetch(url, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
          signal: AbortSignal.timeout(timeoutMs),
        });
        if (response.ok) {
          const reply = (await response.json()) as { result?: T; error?: { code: number } };
          if (reply.error === undefined && reply.result !== undefined) return reply.result;
          problem = `error ${reply.error?.code ?? "without a result"}`;
        } else {
          problem = `HTTP ${response.status}`;
          retryable = response.status === 429 || response.status >= 500;
        }
      } catch {
        problem = "no usable answer";
      }
      if (!retryable || attempt === MAX_ATTEMPTS) throw new Error(`Solana RPC ${method} failed: ${problem}`);
      await sleep(500 * 2 ** (attempt - 1));
    }
  }
}
