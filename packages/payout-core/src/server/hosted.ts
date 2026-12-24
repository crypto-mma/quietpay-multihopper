import { DEFAULT_LIMITS, MAX_RECIPIENTS } from "../csv.ts";
import { percentFee } from "../fees.ts";
import { DEVNET_USDC_MINT, USDC_DECIMALS } from "../money.ts";
import type { HostedQuote } from "../quote.ts";
import { ENVIRONMENTS, MultiHopperClient, MultiHopperError } from "./client.ts";
import { Ledger } from "./ledger.ts";
import { PayoutService } from "./service.ts";
import { handleWebhook, signatureOf } from "./webhook.ts";

/** The public preview: a devnet quote and a webhook receiver. Neither can create or pay a transfer. */

const HOPS = 3;
const DIGITS = /^[1-9]\d{0,15}$/;
/** Someone is watching the page, so a rate limit is reported instead of waited out. */
const LONGEST_WAIT_MS = 1_000;

type Env = Record<string, string | undefined>;

/** The preview runs on devnet only. Any other base URL is refused, so a changed variable cannot reach production. */
export function hostedClient(env: Env): MultiHopperClient {
  if (env.MULTIHOPPER_BASE_URL !== ENVIRONMENTS.devnet.origin) throw new Error("MULTIHOPPER_BASE_URL must be the devnet address.");
  return new MultiHopperClient({
    environment: "devnet",
    apiKey: env.MULTIHOPPER_API_KEY ?? "",
    timeoutMs: 8_000,
    sleep: (ms) => new Promise((resolve) => setTimeout(resolve, Math.min(ms, LONGEST_WAIT_MS))),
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
  try {
    const answer = await client().estimate({ tokenMint: DEVNET_USDC_MINT, amountRaw, tokenDecimals: USDC_DECIMALS, hops: HOPS, destinationCount: people });
    const { tokens, sol, integratorPercentShare } = answer;
    if (!answer.isTestMode) throw new Error("Not a devnet answer");
    const quote: HostedQuote = {
      network: "devnet",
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
    if (code === "MH_004") return json(429, { error: "MultiHopper devnet is busy. Try again in a minute." });
    return json(502, { error: "MultiHopper devnet did not answer. Try again in a minute." });
  }
}

/**
 * `POST /api/webhook`. The preview has no database, so it checks the signature, answers and keeps
 * nothing. A deployment with real payouts passes a service backed by a shared BatchStore.
 */
export async function webhookResponse(request: Request, env: Env): Promise<Response> {
  const rawBody = await request.text();
  const secret = env.MULTIHOPPER_WEBHOOK_SECRET ?? "";
  const service = new PayoutService({ client: hostedClient(env), ledger: new Ledger() });
  const status = await handleWebhook(service, secret, rawBody, signatureOf(request.headers));
  // Signed requests only: anyone can send a 401, so nothing from it is logged.
  console.log(status === 401 ? "webhook 401" : `webhook ${status} ${request.headers.get("x-mh-event") ?? ""} ${shapeOf(rawBody)}`);
  return json(status, { received: status === 200 });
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
