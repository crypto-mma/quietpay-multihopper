import { QUALIFYING_THRESHOLD_RAW, formatUsdc } from "@quietpay/payout-core";
import type { SampleVolume } from "./sample-run.ts";

export function VolumePanel({ volume }: { volume: SampleVolume | null }) {
  const before = volume?.beforeExclusion;
  const figure = (raw: bigint | null | undefined) => (raw == null ? "No data yet" : `$${formatUsdc(raw)}`);
  const goal = formatUsdc(QUALIFYING_THRESHOLD_RAW).replace(".00", "");

  return (
    <section className="card volume" aria-labelledby="volume-title">
      <h2 id="volume-title">Volume check</h2>
      <p>Our ledger is compared with MultiHopper&apos;s usage report. The smaller figure counts.</p>
      <dl>
        <div>
          <dt>QuietPay ledger, sample</dt>
          <dd>{figure(before?.ledgerRaw)}</dd>
        </div>
        <div>
          <dt>
            <code>GET /usage</code>, simulated
          </dt>
          <dd>{figure(before?.usageRaw)}</dd>
        </div>
        {before && (
          <div>
            <dt>{before.state === "match" ? "Both agree. Taken out as test volume" : "They differ. Taken out as test volume"}</dt>
            <dd>{before.adoptedRaw === 0n ? "$0.00" : `-$${formatUsdc(before.adoptedRaw)}`}</dd>
          </div>
        )}
        <div className="counted">
          <dt>Production volume</dt>
          <dd data-testid="production-volume">${formatUsdc(volume?.result.adoptedRaw ?? 0n)}</dd>
        </div>
      </dl>
      <p className="note">
        Volume is the fee MultiHopper keeps, divided by 0.0025. Test, failed, refunded, free and EVM transfers count as $0. The challenge starts at ${goal}.
      </p>
    </section>
  );
}
