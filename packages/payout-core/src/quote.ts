/** The answer of `GET /api/quote`: what MultiHopper's devnet said. Raw units as text, because JSON has no bigint. */
export interface HostedQuote {
  network: "devnet";
  people: number;
  deliveredRaw: string;
  feeRaw: string;
  partnerShareRaw: string;
  payerSendsRaw: string;
  solUpFrontLamports: string;
  solRefundableLamports: string;
  quotedAt: string;
}
