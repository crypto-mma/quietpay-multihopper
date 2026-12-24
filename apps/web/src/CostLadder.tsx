import { HOP_FREE_UNTIL_RAW, SAMPLE_SOL_PRICE_CENTS, formatUsdc, lamportsToCents, previewFees } from "@quietpay/payout-core";

const HOPS = 3;

function dollars(cents: bigint): string {
  return `$${cents / 100n}.${(cents % 100n).toString().padStart(2, "0")}`;
}

export function CostLadder({ totalRaw, people }: { totalRaw: bigint; people: number }) {
  const fees = previewFees({ deliveredRaw: totalRaw, recipients: people, hopCount: HOPS, solPriceCents: SAMPLE_SOL_PRICE_CENTS });
  const cents = (lamports: bigint) => lamportsToCents(lamports, SAMPLE_SOL_PRICE_CENTS);
  const hopFee = cents(fees.hopFeeLamports);
  const network = cents(fees.networkFeeLamports);

  return (
    <div className="ladder">
      <dl>
        <div>
          <dt>{people === 1 ? "1 person receives" : `${people} people receive`}</dt>
          <dd>{formatUsdc(fees.deliveredRaw)} USDC</dd>
        </div>
        <div>
          <dt>
            Routing fee, 0.5%
            <small>Includes QuietPay&apos;s 0.25% partner share, {formatUsdc(fees.partnerShareRaw)} USDC</small>
          </dt>
          <dd>{formatUsdc(fees.percentFeeRaw)} USDC</dd>
        </div>
        <div>
          <dt>Wallet screening, {fees.screens} at $0.04</dt>
          <dd>{dollars(fees.screeningCents)}</dd>
        </div>
        <div>
          <dt>
            Hop fee, {HOPS} hops
            <small>$0 for payouts up to $50</small>
          </dt>
          <dd data-testid="hop-fee" data-free={totalRaw <= HOP_FREE_UNTIL_RAW}>
            {dollars(hopFee)}
          </dd>
        </div>
        <div>
          <dt>Solana network</dt>
          <dd>{dollars(network)}</dd>
        </div>
      </dl>
      <div className="total">
        <span>You send</span>
        <strong data-testid="you-send">
          {formatUsdc(fees.totalUsdcRaw)} <small>USDC</small>
        </strong>
        <span className="sol">and about {dollars(fees.screeningCents + hopFee + network)} in SOL</span>
      </div>
      <p className="note">
        SOL costs use a sample rate of $60. Add about 0.0015 SOL for each person who has never held USDC. On devnet MultiHopper also charged $0.04 to
        screen each hop wallet. Its quote is final.
      </p>
    </div>
  );
}
