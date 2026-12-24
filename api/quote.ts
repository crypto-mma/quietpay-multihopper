import { hostedClient, quoteResponse } from "../packages/payout-core/src/server/hosted.ts";

export function GET(request: Request): Promise<Response> {
  return quoteResponse(request, () => hostedClient(process.env));
}
