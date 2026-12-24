import type { UsageSummary } from "./volume.ts";

/** Wallets are valid addresses generated for this sample. Nobody holds their keys. */
export const SAMPLE_PAYER = "94vxGZM2o1upSNA8sF7APSHZha4jMY6DCsJGibhL34KV";
export const SAMPLE_CSV = `external_id,name,purpose,wallet,amount_usdc
dec-eng-01,Protocol engineer,December salary,HofgpKYcFHfvHHZXwQT6pTDq3SVjbzzEuPjadzRvVEwf,2400.00
dec-design-02,Design contributor,Brand refresh invoice,J8yURUTrhw4oZuWAaykqVZbsF6GfH4PRuYucYukFNF3t,1150.00
bounty-117,Bounty winner,Docs bounty first place,AvWW8ecSnWDAuE7T47yr4C2c8KEZPR1ojtQEUCzr5PpN,500.00
video-042,Video creator,Launch video,AkWe4JQRcTJrMkjQ6LweEDyYsy4etbtUkLoqm8rMd16K,320.00
mod-dec-05,Community moderator,December weekend shifts,DBaF5RiKgr6fMySzHWYVvks2ERHbG2trwyK5Lpur1X8,45.00
`;

/** The $60 SOL price used in MultiHopper's own pricing example. Preview only. */
export const SAMPLE_SOL_PRICE_CENTS = 6_000n;

/** What GET /usage would return for a test key that ran the sample once. */
export const SAMPLE_USAGE: UsageSummary = {
  totalTransfers: 1,
  completedTransfers: 1,
  failedTransfers: 0,
  totalVolumeRaw: "4415000000",
  totalFlatFeeEarned: 0,
  totalPayouts: 1,
  tokenFeesEarned: [
    { tokenMint: "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v", tokenDecimals: 6, amountRaw: "11037500" },
  ],
  isTestMode: true,
};
