/**
 * One status model for v1 and v2 transfers. Only `delivered` means people were paid.
 * MultiHopper's own word "completed" is ambiguous in v2 ("closed, outcome not recorded"),
 * so it never maps to success there.
 */
export type PayoutStatus =
  | "reserved"
  | "create_unknown"
  | "create_rejected"
  | "awaiting_payment"
  | "screening"
  | "in_transit"
  | "paying"
  | "delivered"
  | "screening_refused"
  | "refunded"
  | "payment_window_closed"
  | "failed"
  | "closed_unverified";

export type StatusTone = "neutral" | "progress" | "success" | "problem";

const ORDER: readonly PayoutStatus[] = [
  "reserved",
  "create_unknown",
  "awaiting_payment",
  "screening",
  "in_transit",
  "paying",
];

const TERMINAL: ReadonlySet<PayoutStatus> = new Set([
  "create_rejected",
  "delivered",
  "screening_refused",
  "refunded",
  "payment_window_closed",
  "failed",
  "closed_unverified",
]);

const DESCRIPTIONS: Record<PayoutStatus, { label: string; detail: string; tone: StatusTone }> = {
  reserved: { label: "Checking", detail: "The payout is recorded and is being priced.", tone: "neutral" },
  create_unknown: {
    label: "Needs a retry",
    detail: "No clear answer from MultiHopper. The same request can be sent again safely.",
    tone: "problem",
  },
  create_rejected: { label: "Not created", detail: "MultiHopper rejected the request. No money moved.", tone: "problem" },
  awaiting_payment: { label: "Waiting for payment", detail: "One payment from the payer's wallet starts the payout.", tone: "neutral" },
  screening: { label: "Screening", detail: "Payment received. Wallets are being checked.", tone: "progress" },
  in_transit: { label: "On its way", detail: "Screening passed. The money is moving through its route.", tone: "progress" },
  paying: { label: "Paying people", detail: "Recipients are being paid now.", tone: "progress" },
  delivered: { label: "Delivered", detail: "Every recipient has been paid.", tone: "success" },
  screening_refused: {
    label: "Refused by screening",
    detail: "Nobody was paid. The money goes back to your refund wallet. The screening fee is kept.",
    tone: "problem",
  },
  refunded: { label: "Refunded", detail: "Unpaid money went back to your refund wallet.", tone: "problem" },
  payment_window_closed: {
    label: "Payment window closed",
    detail: "The full payment did not arrive in 30 minutes. Anything received goes back.",
    tone: "problem",
  },
  failed: { label: "Failed", detail: "The transfer could not be set up. Nobody was paid.", tone: "problem" },
  closed_unverified: {
    label: "Closed, needs checking",
    detail: "The transfer closed without a recorded result. Do not pay again until it is checked.",
    tone: "problem",
  },
};

export function describeStatus(status: PayoutStatus) {
  return DESCRIPTIONS[status];
}

export function isPaid(status: PayoutStatus): boolean {
  return status === "delivered";
}

export function isTerminal(status: PayoutStatus): boolean {
  return TERMINAL.has(status);
}

export interface PayoutProgress {
  paid: number;
  total: number;
}

/** True only for an ending where provably nobody was paid. A refund without a payout count is not proof. */
export function paidNobody(status: PayoutStatus, payouts: PayoutProgress | null): boolean {
  switch (status) {
    case "create_rejected":
    case "payment_window_closed":
    case "failed":
    case "screening_refused":
      return (payouts?.paid ?? 0) === 0;
    case "refunded":
      return payouts?.paid === 0;
    default:
      return false;
  }
}

/** Maps a v2 status. Returns null for a word the docs do not define, so callers keep what they had. */
export function statusFromV2(
  status: string,
  refundReason?: string | null,
  payouts?: PayoutProgress | null,
): PayoutStatus | null {
  switch (status) {
    case "awaiting_payment":
    case "screening":
    case "in_transit":
    case "paying":
    case "payment_window_closed":
    case "failed":
      return status;
    case "delivered":
      return payouts && payouts.paid < payouts.total ? "closed_unverified" : "delivered";
    case "refunded":
      return refundReason === "screening_refused" ? "screening_refused" : "refunded";
    case "completed":
      return "closed_unverified";
    default:
      return null;
  }
}

/** Maps a v1 status. v1 `completed` counts only when every destination is marked paid. */
export function statusFromV1(status: string, destinationStatuses: readonly string[]): PayoutStatus | null {
  switch (status) {
    case "quote":
    case "awaiting_signature":
      return "awaiting_payment";
    case "processing":
    case "active":
      return "in_transit";
    case "completed":
      return destinationStatuses.every((each) => each === "paid") ? "delivered" : "closed_unverified";
    case "refunded":
      return "refunded";
    case "expired":
      return "payment_window_closed";
    case "failed":
      return "failed";
    default:
      return null;
  }
}

export interface Transition {
  status: PayoutStatus;
  changed: boolean;
  /** A closed payout was told a different ending. The first ending stands and a person should look. */
  conflict: boolean;
}

/** Forward only. Replayed or late events cannot reopen a payout or turn a refusal into a success. */
export function transition(current: PayoutStatus, next: PayoutStatus): Transition {
  if (current === next) return { status: current, changed: false, conflict: false };
  if (isTerminal(current)) return { status: current, changed: false, conflict: isTerminal(next) };
  if (!isTerminal(next) && ORDER.indexOf(next) < ORDER.indexOf(current)) {
    return { status: current, changed: false, conflict: false };
  }
  return { status: next, changed: true, conflict: false };
}
