import { createPayoutResponse, getPayoutResponse } from "../packages/payout-core/src/server/hosted.ts";

export function POST(request: Request): Promise<Response> {
  return createPayoutResponse(request, process.env);
}

export function GET(request: Request): Promise<Response> {
  return getPayoutResponse(request, process.env);
}
