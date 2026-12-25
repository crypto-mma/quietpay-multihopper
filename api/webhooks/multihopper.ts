import { webhookResponse } from "../../packages/payout-core/src/server/hosted.ts";

export function POST(request: Request): Promise<Response> {
  return webhookResponse(request, process.env);
}
