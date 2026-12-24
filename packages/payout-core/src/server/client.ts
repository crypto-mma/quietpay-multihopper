import type { UsageSummary } from "../volume.ts";

/**
 * MultiHopper keys belong to the deployment that minted them; the prefix alone does not switch
 * networks. Production real money needs `allowLive` so a stray env var cannot turn it on.
 */
export const ENVIRONMENTS = {
  devnet: { origin: "https://devnet.multihopper.com", keyPrefix: "mh_test_", isTestMode: true },
  production_test: { origin: "https://multihopper.com", keyPrefix: "mh_test_", isTestMode: true },
  production: { origin: "https://multihopper.com", keyPrefix: "mh_live_", isTestMode: false },
} as const;
export type Environment = keyof typeof ENVIRONMENTS;

const IDEMPOTENCY_KEY = /^[A-Za-z0-9._-]{8,64}$/;
const MAX_ATTEMPTS = 3;
/** The list returns the newest transfers only. It has no second page: devnet ignores offset and cursor. */
const LIST_LIMIT = 100;
/** Room for our clock and MultiHopper's to disagree when a search stops at an older transfer. */
const CLOCK_SKEW_MS = 5 * 60_000;
const TOP_UP =
  "The rewards wallet is probably below the rent-exempt minimum (890,880 lamports). Retrying does not help. Top it up, then ";
const LOST_TRY = "An earlier try got no answer, so a transfer may exist: resume this payout, do not start a new one.";

export class MultiHopperError extends Error {
  readonly code: string;
  /** The message without its code. */
  readonly reason: string;
  readonly status: number | null;
  readonly requestId: string | null;
  /** True when the request may have taken effect although no usable answer came back. */
  readonly outcomeUnknown: boolean;

  constructor(code: string, message: string, status: number | null, requestId: string | null, outcomeUnknown?: boolean) {
    super(`${code}: ${message}`);
    this.name = "MultiHopperError";
    this.code = code;
    this.reason = message;
    this.status = status;
    this.requestId = requestId;
    this.outcomeUnknown =
      outcomeUnknown ?? (status === null || status >= 500 || status === 408 || code === "MH_072" || code === "MH_071");
  }
}

export interface CreateTransferV2 {
  payer: string;
  refundAddress: string;
  /** Total delivered, in base units. The 0.5% fee comes on top. */
  amount: string;
  tokenMint: string;
  destinations: { address: string; amount: string }[];
  hopCount: number;
  referenceId: string;
}

export interface TransferV2 {
  transferId: string;
  referenceId: string | null;
  status: string;
  amount: string;
  tokenMint: string | null;
  refundAddress: string;
  payer: string | null;
  refundReason?: string | null;
  createdAt?: string;
  /** MultiHopper closes the transfer after this, about 24 hours after the payment window. */
  deadline?: string;
  mode?: "test" | "live";
  /** On devnet this counts the hop wallets too, not only the payer and the recipients. */
  screening?: { screens: number; feeLamports: string };
  /** `hopFeeLamports`, `networkFeeLamports` and `screeningFeeLamports` add up to `payment.solAmount`. */
  fees: {
    platformFee: string;
    hopFeeLamports: string;
    networkFeeLamports: string;
    screeningFeeLamports: string;
    intermediateHops: number;
  };
  /** Only while the transfer waits for payment. The payer sends both `amount` of the token and `solAmount` of SOL. */
  payment?: { address: string; tokenAccount?: string; amount: string; solAmount?: string; received: string; payBy: string } | null;
  /** Missing until the payment has arrived. */
  progress?: { hops: { done: number; total: number }; payouts: { paid: number; total: number } } | null;
}

export interface UsageRange {
  fromDate?: string | undefined;
  toDate?: string | undefined;
}

export interface EstimateRequest {
  tokenMint: string;
  /** What the payer sends, fee included. */
  amountRaw: string;
  tokenDecimals: number;
  hops?: number;
  destinationCount?: number;
  arrivalSeconds?: number;
}

/** The fields QuietPay reads, as devnet sent them on 2026-12-24. The v1 route needs more SOL than the v2 payment. */
export interface Estimate {
  isTestMode: boolean;
  integratorPercentShare: string;
  tokens: { amountRaw: string; feeRaw: string; netDeliveredRaw: string };
  sol: { requiredSolUpFrontLamports: number; refundableLamports: number };
}

export interface CreateTransferV1 {
  tokenMint: string;
  tokenSymbol: string;
  tokenDecimals: number;
  /** Gross, unlike v2: the percentage fee comes out of this amount. */
  amountRaw: string;
  amountTokens: string;
  sourceOwner: string;
  destinations: { wallet: string; amountRaw: string }[];
  hops?: number;
  arrivalSeconds?: number;
  externalId: string;
}

export interface TransferV1 {
  id: string;
  externalId: string | null;
  /** "quote" after create, "awaiting_signature" after prepare. */
  status: string;
  isTest: boolean;
  destinations?: { wallet: string; amountRaw: string; status: string; payoutSignature: string | null }[];
}

/** Unsigned transactions. They go to the customer's wallet; this code never signs. */
export interface PreparedTransactions {
  transfer: TransferV1;
  preparedTxs: Record<string, unknown>;
}

export interface BroadcastSignatures {
  keeperFundingSignature: string;
  routeInitSignatures: string[];
  orchestratorInitSignature?: string;
  sessionInitSignatures?: string[];
  dispersionInitSignatures?: string[];
}

export interface ClientOptions {
  environment: Environment;
  apiKey: string;
  allowLive?: boolean;
  /** Local fake server in tests. Refused for the production environment. */
  origin?: string;
  timeoutMs?: number;
  sleep?: (ms: number) => Promise<void>;
}

interface RequestOptions {
  body?: unknown;
  idempotencyKey?: string;
  /** Reads and pricing calls have no side effects, so they retry without a key. */
  safe?: boolean;
}

export class MultiHopperClient {
  readonly environment: Environment;
  readonly isTestMode: boolean;
  readonly #apiKey: string;
  readonly #origin: string;
  readonly #timeoutMs: number;
  readonly #sleep: (ms: number) => Promise<void>;

  constructor(options: ClientOptions) {
    const { origin, keyPrefix, isTestMode } = ENVIRONMENTS[options.environment];
    if (!options.apiKey.startsWith(keyPrefix)) {
      throw new Error(`The ${options.environment} environment needs a key that starts with ${keyPrefix}`);
    }
    if (!isTestMode && options.allowLive !== true) throw new Error("Live transfers are off. Pass allowLive to turn them on.");
    if (!isTestMode && options.origin) throw new Error("A live key can only be sent to MultiHopper.");
    this.environment = options.environment;
    this.isTestMode = isTestMode;
    this.#apiKey = options.apiKey;
    this.#origin = options.origin ?? origin;
    this.#timeoutMs = options.timeoutMs ?? 15_000;
    this.#sleep = options.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
  }

  // REST v2: one customer payment for every payout. This is what QuietPay uses.

  /** The same key and body return the first answer again, so its status can be out of date. */
  create(body: CreateTransferV2, idempotencyKey: string): Promise<TransferV2> {
    return this.#request("POST", "/api/v2/solana/transfers", { body, idempotencyKey });
  }

  getTransfer(transferId: string): Promise<TransferV2> {
    return this.#request("GET", `/api/v2/solana/transfers/${encodeURIComponent(transferId)}`, { safe: true });
  }

  /** The newest transfers first, 100 at most. */
  async listTransfers(limit = LIST_LIMIT): Promise<TransferV2[]> {
    const { transfers } = await this.#request<{ transfers: TransferV2[] }>("GET", `/api/v2/solana/transfers${queryOf({ limit })}`, { safe: true });
    return transfers;
  }

  /**
   * Looks for our own reference among the transfers made since `createdAt`. Returns null only when
   * the list reaches back that far. When newer transfers fill it, this throws instead of answering "not there".
   */
  async findByReference(referenceId: string, createdAt: string): Promise<TransferV2 | null> {
    const since = Date.parse(createdAt) - CLOCK_SKEW_MS;
    const transfers = await this.listTransfers();
    const found = transfers.find((transfer) => transfer.referenceId === referenceId);
    if (found) return found;
    const reachesBack = transfers.length < LIST_LIMIT || transfers.some((transfer) => Date.parse(transfer.createdAt ?? "") < since);
    if (reachesBack) return null;
    throw new Error(
      `MultiHopper lists only the newest ${LIST_LIMIT} transfers and ${referenceId} is not among them, so it may still exist. No new transfer was requested.`,
    );
  }

  // REST v1: MultiHopper documents estimate, prepare, confirm-broadcast and usage only here.

  estimate(body: EstimateRequest): Promise<Estimate> {
    return this.#request("POST", "/api/v1/transfers/estimate", { body, safe: true });
  }

  createV1(body: CreateTransferV1, idempotencyKey: string): Promise<TransferV1> {
    return this.#request("POST", "/api/v1/transfers", { body, idempotencyKey });
  }

  /** Blockhashes last about 60 seconds. After that, call again with a new key. */
  prepare(transferId: string, idempotencyKey: string): Promise<PreparedTransactions> {
    return this.#request("POST", `/api/v1/transfers/${encodeURIComponent(transferId)}/prepare`, { body: {}, idempotencyKey });
  }

  confirm(transferId: string, body: BroadcastSignatures, idempotencyKey: string): Promise<Record<string, unknown>> {
    return this.#request("POST", `/api/v1/transfers/${encodeURIComponent(transferId)}/confirm-broadcast`, {
      body,
      idempotencyKey,
    });
  }

  getTransferV1(transferId: string): Promise<TransferV1> {
    return this.#request("GET", `/api/v1/transfers/${encodeURIComponent(transferId)}`, { safe: true });
  }

  getUsage(range: UsageRange = {}): Promise<UsageSummary> {
    return this.#request("GET", `/api/v1/usage${queryOf({ fromDate: range.fromDate, toDate: range.toDate })}`, { safe: true });
  }

  async #request<T>(method: "GET" | "POST", path: string, options: RequestOptions): Promise<T> {
    const { body, idempotencyKey, safe } = options;
    if (!safe && !IDEMPOTENCY_KEY.test(idempotencyKey ?? "")) {
      throw new Error("Idempotency-Key must be 8 to 64 letters, digits, dots, dashes or underscores.");
    }
    const headers: Record<string, string> = { "x-api-key": this.#apiKey, accept: "application/json" };
    if (body !== undefined) headers["content-type"] = "application/json";
    if (idempotencyKey) headers["idempotency-key"] = idempotencyKey;
    const init: RequestInit = { method, headers, redirect: "error" };
    if (body !== undefined) init.body = JSON.stringify(body);

    let maybeSent = false;
    for (let attempt = 1; ; attempt += 1) {
      let error: MultiHopperError;
      let waitMs = 500 * 2 ** (attempt - 1);
      try {
        const response = await fetch(this.#origin + path, { ...init, signal: AbortSignal.timeout(this.#timeoutMs) });
        const text = await response.text();
        if (response.ok) return JSON.parse(text) as T;
        error = readError(text, response.status);
        // The docs promise a header. Devnet sends the seconds only in the message: "Retry after 51s".
        const retryAfter = Number(response.headers.get("retry-after") ?? /retry after (\d+)s/i.exec(error.reason)?.[1]);
        if (retryAfter > 0) waitMs = Math.min(retryAfter, 60) * 1000;
      } catch (cause) {
        // Dropped connection, timeout or an unreadable 2xx: the request may have gone through.
        error = new MultiHopperError("NO_RESPONSE", cause instanceof Error ? cause.message : "No response", null, null);
      }
      // MH_091 on a change means the rewards wallet cannot cover rent, and waiting does not fill it.
      // Nothing was created, so the ids stay usable. A read has no such cause and is simply retried.
      const needsTopUp = error.code === "MH_091" && !safe;
      if (needsTopUp) {
        error = new MultiHopperError(error.code, `${TOP_UP}submit the file again.`, error.status, error.requestId, false);
      }
      // A clear answer to this try says nothing about an earlier one that was lost.
      if (maybeSent && !error.outcomeUnknown) {
        const message = needsTopUp ? `${TOP_UP}resume. ${LOST_TRY}` : `${error.reason} ${LOST_TRY}`;
        error = new MultiHopperError(error.code, message, error.status, error.requestId, true);
      }
      maybeSent ||= error.outcomeUnknown;
      const retryable =
        !needsTopUp && (error.status === null || error.status === 429 || error.status === 503 || error.code === "MH_072");
      if (!retryable || attempt === MAX_ATTEMPTS) throw error;
      await this.#sleep(waitMs);
    }
  }
}

/** URLSearchParams would write a missing value as the text "undefined". */
function queryOf(values: Record<string, string | number | undefined>): string {
  const query = new URLSearchParams();
  for (const [name, value] of Object.entries(values)) if (value !== undefined) query.set(name, String(value));
  return query.size > 0 ? `?${query}` : "";
}

interface ErrorBody {
  error?: unknown;
  message?: unknown;
}

/** API errors carry an MH code or BAD_REQUEST. An unknown path answers `{ error: "Not Found", message, statusCode }`. */
function readError(text: string, status: number): MultiHopperError {
  let body: ErrorBody | null = null;
  try {
    body = JSON.parse(text) as ErrorBody | null;
  } catch {
    // Not JSON: a proxy page or an empty body. Reported below by its HTTP status.
  }
  const error = body?.error;
  if (typeof error === "object" && error !== null && "code" in error) {
    const { code, message, requestId } = error as { code: string; message: string; requestId?: string };
    return new MultiHopperError(code, message, status, requestId ?? null);
  }
  const message = typeof body?.message === "string" ? body.message : "Unreadable error response";
  return new MultiHopperError(`HTTP_${status}`, message, status, null);
}
