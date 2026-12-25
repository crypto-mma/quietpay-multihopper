import { configResponse } from "../packages/payout-core/src/server/hosted.ts";

export function GET(): Response {
  return configResponse(process.env);
}
