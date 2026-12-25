import { isPayableWallet, isPayerWallet } from "../address.ts";
import { DEFAULT_LIMITS, MAX_RECIPIENTS } from "../csv.ts";
import { percentFee } from "../fees.ts";
import { DEVNET_USDC_MINT, USDC_DECIMALS, USDC_MINT } from "../money.ts";
import type {
  Cluster,
  HostedBlockhashResponse,
  HostedConfig,
  HostedPayoutRequest,
  HostedPayoutResponse,
  HostedPayoutStatusResponse,
  HostedQuote,
} from "../quote.ts";
import { describeStatus, statusFromV2 } from "../status.ts";
import { ENVIRONMENTS, MultiHopperClient, MultiHopperError } from "./client.ts";
import { Ledger } from "./ledger.ts";
import { PayoutService } from "./service.ts";
import { SolanaRpc } from "./solana-rpc.ts";
import { handleWebhook, signatureOf, verifyWebhook } from "./webhook.ts";

/**
 * Hosted serverless handlers for QuietPay.
 * Defaults strictly to devnet preview (`MULTIHOPPER_CLUSTER` unset or `"devnet"`).
 * Mainnet-beta live mode requires explicit opt-in via:
 *   MULTIHOPPER_CLUSTER=mainnet-beta
 *   MULTIHOPPER_ALLOW_LIVE=true
 *   MULTIHOPPER_BASE_URL=https://multihopper.com
 *   MULTIHOPPER_API_KEY=mh_live_...
 */

const HOPS = 3;
const MAX_HOPS = 6;
const DIGITS = /^[1-9]\d{0,15}$/;
const IDEMPOTENCY_KEY = /^[A-Za-z0-9._-]{8,64}$/;
const TRANSFER_ID = /^[A-Za-z0-9._-]{8,128}$/;
const DEFAULT_MAINNET_RPC = "https://api.mainnet-beta.solana.com";
/** Someone is watching the page, so a rate limit is reported instead of waited out. */
const LONGEST_WAIT_MS = 1_000;

export type Env = Record<string, string | undefined>;

export interface PayoutHandlersDeps {
  client?: () => MultiHopperClient;
  blockhash?: () => Promise<{ blockhash: string; lastValidBlockHeight: number }>;
}

/** Reads `MULTIHOPPER_CLUSTER`. Defaults to `"devnet"` when unset; refuses unknown cluster names. */
export function hostedCluster(env: Env): Cluster {
  const raw = env.MULTIHOPPER_CLUSTER?.trim();
  if (!raw || raw === "devnet") return "devnet";
  if (raw === "mainnet-beta") return "mainnet-beta";
  throw new Error(`MULTIHOPPER_CLUSTER must be "devnet" or "mainnet-beta".`);
}

/** Non-secret runtime configuration exposed by `GET /api/config`. */
export function hostedConfig(env: Env): HostedConfig {
  const cluster = hostedCluster(env);
  const liveEnabled =
    cluster === "mainnet-beta" &&
    env.MULTIHOPPER_ALLOW_LIVE === "true" &&
    env.MULTIHOPPER_BASE_URL === ENVIRONMENTS.production.origin &&
    (env.MULTIHOPPER_API_KEY ?? "").startsWith(ENVIRONMENTS.production.keyPrefix);
  return {
    cluster,
    liveEnabled,
    usdcMint: cluster === "mainnet-beta" ? USDC_MINT : DEVNET_USDC_MINT,
    webhookPath: cluster === "mainnet-beta" ? "/api/webhooks/multihopper" : "/api/webhook",
  };
}

/** `GET /api/config`. Never exposes keys, secrets or RPC URLs. */
export function configResponse(env: Env): Response {
  try {
    return json(200, hostedConfig(env));
  } catch {
    return json(500, { error: "Invalid cluster configuration." });
  }
}

/**
 * Builds the MultiHopper API client for the configured cluster.
 * Devnet refuses any URL other than devnet. Mainnet-beta requires `MULTIHOPPER_ALLOW_LIVE=true`,
 * the exact production origin and an `mh_live_` key.
 */
export function hostedClient(env: Env): MultiHopperClient {
  const cluster = hostedCluster(env);
  const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, Math.min(ms, LONGEST_WAIT_MS)));
  if (cluster === "mainnet-beta") {
    if (env.MULTIHOPPER_ALLOW_LIVE !== "true") {
      throw new Error("Mainnet-beta live mode requires MULTIHOPPER_ALLOW_LIVE=true.");
    }
    if (env.MULTIHOPPER_BASE_URL !== ENVIRONMENTS.production.origin) {
      throw new Error("MULTIHOPPER_BASE_URL must be the mainnet production address.");
    }
    return new MultiHopperClient({
      environment: "production",
      apiKey: env.MULTIHOPPER_API_KEY ?? "",
      allowLive: true,
      timeoutMs: 12_000,
      sleep,
    });
  }
  if (env.MULTIHOPPER_BASE_URL !== ENVIRONMENTS.devnet.origin) {
    throw new Error("MULTIHOPPER_BASE_URL must be the devnet address.");
  }
  return new MultiHopperClient({
    environment: "devnet",
    apiKey: env.MULTIHOPPER_API_KEY ?? "",
    timeoutMs: 8_000,
    sleep,
  });
}

/** `GET /api/quote?amount=<raw USDC to deliver>&people=<n>`. Takes no name, wallet or external_id. */
export async function quoteResponse(request: Request, client: () => MultiHopperClient): Promise<Response> {
  const query = new URL(request.url).searchParams;
  const amount = query.get("amount") ?? "";
  const people = Number(query.get("people"));
  if (!DIGITS.test(amount) || BigInt(amount) > DEFAULT_LIMITS.maxBatchRaw || !Number.isInteger(people) || people < 1 || people > MAX_RECIPIENTS) {
    return json(400, { error: "Send an amount up to 50,000 USDC in raw units and 1 to 20 people." });
  }
  const delivered = BigInt(amount);
  const amountRaw = (delivered + percentFee(delivered)).toString();
  let networkLabel = "devnet";
  try {
    const mh = client();
    const isMainnet = mh.environment === "production";
    const network: Cluster = isMainnet ? "mainnet-beta" : "devnet";
    const tokenMint = isMainnet ? USDC_MINT : DEVNET_USDC_MINT;
    networkLabel = isMainnet ? "mainnet" : "devnet";

    const answer = await mh.estimate({ tokenMint, amountRaw, tokenDecimals: USDC_DECIMALS, hops: HOPS, destinationCount: people });
    const { tokens, sol, integratorPercentShare } = answer;
    if (answer.isTestMode !== !isMainnet) {
      throw new Error(isMainnet ? "Not a mainnet answer" : "Not a devnet answer");
    }
    const quote: HostedQuote = {
      network,
      people,
      deliveredRaw: BigInt(tokens.netDeliveredRaw).toString(),
      feeRaw: BigInt(tokens.feeRaw).toString(),
      partnerShareRaw: BigInt(integratorPercentShare).toString(),
      payerSendsRaw: BigInt(tokens.amountRaw).toString(),
      solUpFrontLamports: BigInt(sol.requiredSolUpFrontLamports).toString(),
      solRefundableLamports: BigInt(sol.refundableLamports).toString(),
      quotedAt: new Date().toISOString(),
    };
    // Everyone who loads the same sample shares one call a minute.
    return json(200, quote, "public, s-maxage=60");
  } catch (cause) {
    const code = cause instanceof MultiHopperError ? cause.code : "UNAVAILABLE";
    console.error(`quote failed: ${code}`);
    if (code === "MH_004") return json(429, { error: `MultiHopper ${networkLabel} is busy. Try again in a minute.` });
    return json(502, { error: `MultiHopper ${networkLabel} did not answer. Try again in a minute.` });
  }
}

/**
 * `POST /api/webhook` and `POST /api/webhooks/multihopper`.
 * Always verifies HMAC-SHA256 against the raw body first. Works in both devnet and mainnet-beta modes.
 */
export async function webhookResponse(request: Request, env: Env): Promise<Response> {
  const rawBody = await request.text();
  const secret = env.MULTIHOPPER_WEBHOOK_SECRET ?? "";
  const signature = signatureOf(request.headers);
  if (!verifyWebhook(rawBody, signature, secret)) {
    console.log("webhook 401");
    return json(401, { received: false });
  }
  const service = new PayoutService({ client: hostedClient(env), ledger: new Ledger() });
  const status = await handleWebhook(service, secret, rawBody, signature);
  console.log(`webhook ${status} ${request.headers.get("x-mh-event") ?? ""} ${shapeOf(rawBody)}`);
  return json(status, { received: status === 200 });
}

/**
 * `POST /api/payouts`.
 * Mainnet-beta live mode only: validates recipients, blocks self-dealing, asks MultiHopper v2 for one
 * deposit address, and fetches a fresh Solana mainnet blockhash for wallet signing.
 */
export async function createPayoutResponse(request: Request, env: Env, deps: PayoutHandlersDeps = {}): Promise<Response> {
  const config = safeConfig(env);
  if (!config?.liveEnabled) {
    return json(403, { error: "Live mainnet payouts are disabled on this deployment." });
  }

  let parsed: HostedPayoutRequest;
  try {
    parsed = (await request.json()) as HostedPayoutRequest;
  } catch {
    return json(400, { error: "Send a valid JSON payout request." });
  }

  const validated = validatePayoutRequest(parsed, ownWalletsOf(env));
  if (!validated.ok) return json(400, { error: validated.error });

  const { payer, refundAddress, hopCount, idempotencyKey, destinations, totalRaw } = validated;
  try {
    const mh = (deps.client ?? (() => hostedClient(env)))();
    if (mh.environment !== "production") {
      return json(403, { error: "Live mainnet payouts require the production MultiHopper environment." });
    }
    const transfer = await mh.create(
      {
        payer,
        refundAddress,
        amount: totalRaw.toString(),
        tokenMint: USDC_MINT,
        destinations,
        hopCount,
        referenceId: idempotencyKey,
      },
      idempotencyKey,
    );
    if (!transfer.payment) {
      return json(502, { error: "MultiHopper did not return deposit payment instructions." });
    }
    const solAmount =
      transfer.payment.solAmount ??
      (
        BigInt(transfer.fees.hopFeeLamports) +
        BigInt(transfer.fees.networkFeeLamports) +
        BigInt(transfer.fees.screeningFeeLamports)
      ).toString();

    const getBlockhash = deps.blockhash ?? (() => new SolanaRpc({ url: rpcUrlOf(env) }).getLatestBlockhash());
    const { blockhash, lastValidBlockHeight } = await getBlockhash();

    const answer: HostedPayoutResponse = {
      cluster: "mainnet-beta",
      transferId: transfer.transferId,
      referenceId: transfer.referenceId,
      status: transfer.status,
      tokenMint: transfer.tokenMint ?? USDC_MINT,
      amount: transfer.amount,
      payment: {
        address: transfer.payment.address,
        tokenAccount: transfer.payment.tokenAccount,
        amount: transfer.payment.amount,
        solAmount,
        received: transfer.payment.received,
        payBy: transfer.payment.payBy,
      },
      fees: transfer.fees,
      screening: transfer.screening,
      deadline: transfer.deadline,
      recentBlockhash: blockhash,
      lastValidBlockHeight,
    };
    return json(201, answer);
  } catch (cause) {
    const code = cause instanceof MultiHopperError ? cause.code : "UNAVAILABLE";
    console.error(`payout create failed: ${code}`);
    if (cause instanceof MultiHopperError) {
      if (cause.code === "MH_004") return json(429, { error: "MultiHopper mainnet is busy. Try again in a minute." });
      if (cause.code === "MH_091") {
        return json(503, { error: "Rewards wallet needs more than 890,880 lamports (rent-exempt minimum) before creating payouts." });
      }
      if (cause.code === "MH_071") return json(409, { error: "Idempotency key was already used with a different payout." });
      if (cause.status !== null && cause.status >= 400 && cause.status < 500) {
        return json(cause.status, { error: `MultiHopper rejected the payout request (${cause.code}).` });
      }
    }
    return json(502, { error: "Could not prepare the mainnet payout right now. Try again in a minute." });
  }
}

/**
 * `GET /api/payouts?transferId=<id>` or `GET /api/payouts?blockhash=1`.
 * Mainnet-beta live mode only: reads current transfer state from MultiHopper or refreshes a Solana blockhash.
 */
export async function getPayoutResponse(request: Request, env: Env, deps: PayoutHandlersDeps = {}): Promise<Response> {
  const config = safeConfig(env);
  if (!config?.liveEnabled) {
    return json(403, { error: "Live mainnet payouts are disabled on this deployment." });
  }

  const query = new URL(request.url).searchParams;
  if (query.get("blockhash") === "1") {
    try {
      const getBlockhash = deps.blockhash ?? (() => new SolanaRpc({ url: rpcUrlOf(env) }).getLatestBlockhash());
      const { blockhash, lastValidBlockHeight } = await getBlockhash();
      const body: HostedBlockhashResponse = { cluster: "mainnet-beta", recentBlockhash: blockhash, lastValidBlockHeight };
      return json(200, body);
    } catch {
      console.error("blockhash fetch failed");
      return json(502, { error: "Could not read a recent Solana mainnet blockhash." });
    }
  }

  const transferId = query.get("transferId") ?? "";
  if (!TRANSFER_ID.test(transferId)) {
    return json(400, { error: "Provide a valid transferId or blockhash=1." });
  }

  try {
    const mh = (deps.client ?? (() => hostedClient(env)))();
    const transfer = await mh.getTransfer(transferId);
    const payouts = transfer.progress?.payouts ?? null;
    const mapped = statusFromV2(transfer.status, transfer.refundReason, payouts);
    const view = mapped
      ? describeStatus(mapped)
      : { label: "Needs checking", detail: `MultiHopper reported an unrecognized status (${transfer.status}).`, tone: "problem" as const };
    const body: HostedPayoutStatusResponse = {
      cluster: "mainnet-beta",
      transferId: transfer.transferId,
      rawStatus: transfer.status,
      status: mapped ?? "unknown",
      label: view.label,
      detail: view.detail,
      tone: view.tone,
      payouts,
      refundReason: transfer.refundReason ?? null,
    };
    return json(200, body);
  } catch (cause) {
    const code = cause instanceof MultiHopperError ? cause.code : "UNAVAILABLE";
    console.error(`payout status failed: ${code}`);
    if (cause instanceof MultiHopperError && cause.status === 404) {
      return json(404, { error: "Transfer not found on MultiHopper mainnet." });
    }
    if (cause instanceof MultiHopperError && cause.code === "MH_004") {
      return json(429, { error: "MultiHopper mainnet is busy. Try again in a minute." });
    }
    return json(502, { error: "Could not read transfer status from MultiHopper mainnet." });
  }
}

type ValidatedPayout =
  | {
      ok: true;
      payer: string;
      refundAddress: string;
      hopCount: number;
      idempotencyKey: string;
      destinations: { address: string; amount: string }[];
      totalRaw: bigint;
    }
  | { ok: false; error: string };

function validatePayoutRequest(body: unknown, ownWallets: readonly string[]): ValidatedPayout {
  if (typeof body !== "object" || body === null) return { ok: false, error: "Request body must be an object." };
  const input = body as Record<string, unknown>;
  const payer = typeof input.payer === "string" ? input.payer.trim() : "";
  const refundAddress = typeof input.refundAddress === "string" && input.refundAddress.trim() !== "" ? input.refundAddress.trim() : payer;
  const idempotencyKey = typeof input.idempotencyKey === "string" ? input.idempotencyKey.trim() : "";
  const hopCount = input.hopCount === undefined ? HOPS : Number(input.hopCount);

  if (!isPayerWallet(payer) || (refundAddress !== payer && !isPayableWallet(refundAddress))) {
    return { ok: false, error: "The payer and refund wallets must be valid Solana wallets." };
  }
  if (!IDEMPOTENCY_KEY.test(idempotencyKey)) {
    return { ok: false, error: "idempotencyKey must be 8 to 64 letters, digits, dots, dashes or underscores." };
  }
  if (!Number.isInteger(hopCount) || hopCount < 1 || hopCount > MAX_HOPS) {
    return { ok: false, error: `hopCount must be an integer from 1 to ${MAX_HOPS}.` };
  }
  if (!Array.isArray(input.destinations) || input.destinations.length < 1 || input.destinations.length > MAX_RECIPIENTS) {
    return { ok: false, error: `Provide between 1 and ${MAX_RECIPIENTS} destinations.` };
  }

  const forbidden = new Set([payer, refundAddress, ...ownWallets]);
  const destinations: { address: string; amount: string }[] = [];
  let totalRaw = 0n;

  for (const [index, entry] of (input.destinations as unknown[]).entries()) {
    if (typeof entry !== "object" || entry === null) return { ok: false, error: `Destination ${index + 1} is invalid.` };
    const { address, amount } = entry as { address?: unknown; amount?: unknown };
    if (typeof address !== "string" || !isPayableWallet(address)) {
      return { ok: false, error: `Destination ${index + 1} must be a payable Solana wallet.` };
    }
    if (forbidden.has(address)) {
      return { ok: false, error: "Self-dealing blocked: destinations cannot include the payer, refund wallet or QuietPay's own wallets." };
    }
    if (typeof amount !== "string" || !DIGITS.test(amount)) {
      return { ok: false, error: `Destination ${index + 1} amount must be a positive integer in raw USDC units.` };
    }
    const raw = BigInt(amount);
    if (raw > DEFAULT_LIMITS.maxPerPayoutRaw) {
      return { ok: false, error: `Destination ${index + 1} exceeds the 10,000 USDC per-recipient limit.` };
    }
    totalRaw += raw;
    destinations.push({ address, amount });
  }

  if (totalRaw > DEFAULT_LIMITS.maxBatchRaw) {
    return { ok: false, error: "Total payout exceeds the 50,000 USDC per-batch limit." };
  }

  return { ok: true, payer, refundAddress, hopCount, idempotencyKey, destinations, totalRaw };
}

function safeConfig(env: Env): HostedConfig | null {
  try {
    return hostedConfig(env);
  } catch {
    return null;
  }
}

function ownWalletsOf(env: Env): string[] {
  return (env.MULTIHOPPER_OWN_WALLETS ?? "")
    .split(",")
    .map((wallet) => wallet.trim())
    .filter((wallet) => wallet !== "");
}

function rpcUrlOf(env: Env): string {
  const custom = env.SOLANA_RPC_URL?.trim();
  return custom ? custom : DEFAULT_MAINNET_RPC;
}

/** Field names and types only. Values can be wallets and amounts, which do not belong in a log. */
function shapeOf(rawBody: string): string {
  const describe = (value: unknown, depth: number): unknown => {
    if (value === null || typeof value !== "object") return value === null ? "null" : typeof value;
    if (depth === 0) return Array.isArray(value) ? "array" : "object";
    return Object.fromEntries(Object.entries(value).map(([name, each]) => [name, describe(each, depth - 1)]));
  };
  try {
    return JSON.stringify(describe(JSON.parse(rawBody), 2));
  } catch {
    return "not JSON";
  }
}

function json(status: number, body: unknown, cache = "no-store"): Response {
  return Response.json(body, { status, headers: { "cache-control": cache } });
}
