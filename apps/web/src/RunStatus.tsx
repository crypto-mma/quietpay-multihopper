import { type PayoutStatus, describeStatus } from "@quietpay/payout-core";
import type { SampleBatch } from "./sample-run.ts";

const STEPS: { label: string; reached: readonly PayoutStatus[] }[] = [
  { label: "Payment", reached: ["awaiting_payment", "screening", "in_transit", "paying", "delivered", "screening_refused"] },
  { label: "Screening", reached: ["screening", "in_transit", "paying", "delivered", "screening_refused"] },
  { label: "Route", reached: ["in_transit", "paying", "delivered"] },
  { label: "Payout", reached: ["paying", "delivered"] },
];

export function RunStatus({ batch }: { batch: SampleBatch }) {
  const { label, detail, tone } = describeStatus(batch.status);
  return (
    <div className="status" data-tone={tone} data-status={batch.status} data-testid="run-status" role="status">
      <ol>
        {STEPS.map((step) => (
          <li key={step.label} data-reached={step.reached.includes(batch.status)}>
            {step.label}
          </li>
        ))}
      </ol>
      <p>
        <strong>Sample: {label.toLowerCase()}.</strong> {detail}
      </p>
    </div>
  );
}
