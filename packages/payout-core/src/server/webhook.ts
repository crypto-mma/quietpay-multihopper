import { createHmac, timingSafeEqual } from "node:crypto";
import type { PayoutService } from "./service.ts";

/** Devnet sent the first name on 2026-12-24. The docs give the second. */
const SIGNATURE_HEADERS = ["x-mh-signature", "x-multihopper-signature"];
const HEX_SHA256 = /^[0-9a-f]{64}$/i;

export function signatureOf(headers: { get(name: string): string | null }): string | null {
  return SIGNATURE_HEADERS.map((name) => headers.get(name)).find((value) => value !== null) ?? null;
}

export function signWebhook(rawBody: string, secret: string): string {
  return createHmac("sha256", secret).update(rawBody, "utf8").digest("hex");
}

/** Must see the raw body: re-serialised JSON has different bytes and never matches. */
export function verifyWebhook(rawBody: string, signature: string | null | undefined, secret: string): boolean {
  if (secret === "" || !signature || !HEX_SHA256.test(signature)) return false;
  return timingSafeEqual(Buffer.from(signature, "hex"), Buffer.from(signWebhook(rawBody, secret), "hex"));
}

/** v1 events carry the id as a number, v2 ids are strings. */
function transferIdOf(rawBody: string): string | null {
  try {
    const event = JSON.parse(rawBody) as { transferId?: unknown; data?: { transferId?: unknown } } | null;
    const id = event?.transferId ?? event?.data?.transferId;
    return typeof id === "string" || Number.isSafeInteger(id) ? String(id) : null;
  } catch {
    return null;
  }
}

/**
 * A signed event only says "look again". The status always comes from GET /transfers/{id}, so a
 * replayed or out-of-order event cannot change a payout. Returns the HTTP status to send back;
 * MultiHopper retries on 5xx.
 */
export async function handleWebhook(
  service: PayoutService,
  secret: string,
  rawBody: string,
  signature: string | null | undefined,
): Promise<200 | 400 | 401 | 500> {
  if (!verifyWebhook(rawBody, signature, secret)) return 401;
  const transferId = transferIdOf(rawBody);
  if (transferId === null) return 400;
  try {
    await service.refresh(transferId);
    return 200;
  } catch {
    return 500;
  }
}
