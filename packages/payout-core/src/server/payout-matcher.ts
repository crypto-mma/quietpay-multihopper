import { createHash } from "node:crypto";
import { ASSOCIATED_TOKEN_PROGRAM, TOKEN_PROGRAM, decodeAddress, encodeAddress, isOnCurve } from "../address.ts";
import type { ParsedTransaction, SolanaRpc } from "./solana-rpc.ts";

const PAGE_SIZE = 1000;
const MAX_PAGES = 10;

export interface ExpectedPayout {
  wallet: string;
  mint: string;
  amountRaw: bigint;
  /** ISO times. A payout outside this window is somebody else's payment. */
  from: string;
  to: string;
}

/** Finds the finalized transaction that paid one recipient, or null unless exactly one fits. */
export interface PayoutMatcher {
  find(payout: ExpectedPayout, alreadyUsed: ReadonlySet<string>): Promise<string | null>;
}

/**
 * MultiHopper v2 reports how many people were paid, not which transactions paid them. This reads
 * the recipient's USDC account on chain. It matches account, mint, exact amount and time, not the
 * sender: the sender is a MultiHopper route that is different each time. Two fits mean null.
 */
export class OnchainPayoutMatcher implements PayoutMatcher {
  readonly #rpc: Pick<SolanaRpc, "getSignaturesForAddress" | "getParsedTransaction">;

  constructor(rpc: Pick<SolanaRpc, "getSignaturesForAddress" | "getParsedTransaction">) {
    this.#rpc = rpc;
  }

  async find(payout: ExpectedPayout, alreadyUsed: ReadonlySet<string>): Promise<string | null> {
    const account = associatedTokenAddress(payout.wallet, payout.mint);
    const fits: string[] = [];
    for (const signature of await this.#signaturesInWindow(account, payout)) {
      if (alreadyUsed.has(signature)) continue;
      const transaction = await this.#rpc.getParsedTransaction(signature);
      if (transaction && receivedBy(account, payout.mint, transaction) === payout.amountRaw) fits.push(signature);
    }
    return fits.length === 1 ? (fits[0] ?? null) : null;
  }

  async #signaturesInWindow(account: string, { from, to }: ExpectedPayout): Promise<string[]> {
    const start = Date.parse(from) / 1000;
    const end = Date.parse(to) / 1000;
    const found: string[] = [];
    let before: string | undefined;
    for (let page = 0; page < MAX_PAGES; page += 1) {
      const infos = await this.#rpc.getSignaturesForAddress(account, { limit: PAGE_SIZE, ...(before && { before }) });
      for (const { signature, err, blockTime } of infos) {
        // Without a time we cannot tell which payment this was.
        if (err === null && blockTime != null && blockTime >= start && blockTime <= end) found.push(signature);
      }
      const last = infos.at(-1);
      if (!last || infos.length < PAGE_SIZE || (last.blockTime != null && last.blockTime < start)) return found;
      before = last.signature;
    }
    throw new Error("This wallet has too many transactions to search.");
  }
}

function receivedBy(account: string, mint: string, { meta, transaction }: ParsedTransaction): bigint {
  if (!meta || meta.err !== null) return 0n;
  const index = transaction.message.accountKeys.findIndex((key) => key.pubkey === account);
  const balance = (side: "preTokenBalances" | "postTokenBalances") =>
    BigInt(meta[side]?.find((each) => each.accountIndex === index && each.mint === mint)?.uiTokenAmount.amount ?? 0);
  return balance("postTokenBalances") - balance("preTokenBalances");
}

/** The account that holds a wallet's USDC: the first off-curve hash, counting the bump down from 255. */
export function associatedTokenAddress(wallet: string, mint: string): string {
  const seeds = [wallet, TOKEN_PROGRAM, mint].map((address) => {
    const bytes = decodeAddress(address);
    if (!bytes) throw new Error("Not a Solana address");
    return bytes;
  });
  for (let bump = 255; bump >= 0; bump -= 1) {
    const hash = createHash("sha256");
    for (const seed of seeds) hash.update(seed);
    hash.update(Uint8Array.of(bump)).update(decodeAddress(ASSOCIATED_TOKEN_PROGRAM) ?? "").update("ProgramDerivedAddress");
    const digest = hash.digest();
    if (!isOnCurve(digest)) return encodeAddress(digest);
  }
  throw new Error("No token account address exists for this wallet");
}
