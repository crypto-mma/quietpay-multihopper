# Submission draft for Superteam Earn

**Not submitted.** Only a person may submit: the listing is marked HUMAN_ONLY. It closes on 2027-01-11 at 21:59:59 UTC.

The listing says "DO NOT SUBMIT A PROJECT UNTIL YOU HAVE INTEGRATED MULTIHOPPER." and asks for $100,000 of production volume. **Production volume: $0**, so this entry does not qualify yet. Each part marked OPEN needs a real value first. `make verify` checks the numbers below against the measured files.

## 1. Links

- Live product: https://quietpay-multihopper.vercel.app
- Repository and documentation: https://github.com/crypto-mma/quietpay-multihopper
- Demo video, narrated in English, under 2 minutes: https://youtu.be/VDXfKqJYsVw. Silent copy with captions: [quietpay-v1-silent-1080p.mp4](demo/quietpay-v1-silent-1080p.mp4)

## 2. The user problem

QuietPay is for small Solana teams that pay contributors, prize winners and creators in USDC. Paying them from a spreadsheet, one transfer at a time, invites three problems:

- Someone can be paid twice after a crash, a retry or a second click.
- Paying straight from the treasury makes it easy to line up everyone's pay side by side.
- There is no receipt that covers one person and says nothing about the others.

QuietPay takes one CSV with up to 20 people. It shows the total and every fee, prepares one payment for the whole file, and gives each person a receipt for their own payment only. The website shows this as a sample today, because wallet signing is not built yet.

## 3. How QuietPay uses MultiHopper

- **One payment, many recipients.** One v2 Solana transfer carries the whole file. MultiHopper returns one payment address, screens the wallets, routes the money and pays each person. QuietPay never holds a private key.
- **No double payment.** Each `external_id` is written to a ledger before MultiHopper is called, and the request carries an `Idempotency-Key`. Code: [`reserve`](../packages/payout-core/src/server/ledger.ts#L42).
- **Webhooks are checked, and never trusted for the status.** A signed event only tells QuietPay to read the status again from the API. Code: [`verifyWebhook`](../packages/payout-core/src/server/webhook.ts#L17).
- **A refused wallet stays refused.** A payout that screening refuses can never show as paid. Code: [`transition`](../packages/payout-core/src/status.ts#L161).
- **Names stay with the payer.** Names, purposes and the CSV's `external_id` are not sent to MultiHopper.
- **Honest volume.** Volume is the fee MultiHopper collects divided by 0.0025. It is compared with `GET /api/v1/usage`, and the smaller figure is used.

Example from the live site: 5 people receive 4,415.00 USDC. The payer sends 4,437.075 USDC, including a 22.075 USDC routing fee. MultiHopper's devnet returned the same two figures.

Routing reduces casual linkability; public-chain history remains visible. It does not make anyone anonymous.

## 4. What was measured

| Check | Result | How to repeat it |
| --- | --- | --- |
| Tests | 220 tests passed, none skipped | `make test` |
| Browser, desktop and phone width | 71 browser checks passed (devnet preview and mainnet-beta wallet flow) | `make web-check` |
| Real calls to MultiHopper's devnet | 11 devnet checks passed. One payment request for 5 people, never paid | `make devnet-check`, needs a devnet key |
| Read-only calls to MultiHopper's mainnet | 10 mainnet checks passed (`isTestMode: false`, 0 transfers created) | `make mainnet-check`, needs a live key |
| Live webhook receiver | 7 webhook checks passed: forged requests get 401, signed ones 200. Registered on devnet as webhook ID 698 | `make webhook-check`. Without keys it sends the two forgeries anyone can send |

MultiHopper's own devnet events have also arrived, passed the signature check and been answered with 200: `transfer.quote_created` (v1) and `solana_transfer.payment_window_closed` (v2).

## 5. Scope and limitations

- Devnet quote and webhook preview. Live mainnet payouts are off on this preview; persistent database storage is not built yet.
- No transfer has been paid, so delivery and refunds have only run against a local imitation of the API.
- The payout on the web page is a sample and says so. The live quote is real.
- QuietPay has not had an outside security review.

## 6. Integration identifier and transaction evidence

OPEN. Needs production onboarding, and MultiHopper's written confirmation of the identifier tied to this entry.

## 7. Qualifying volume, customers and contact

- Qualifying volume: OPEN. $0 of $100,000 today.
- Customers and use cases: OPEN. None today.
- Contact details: OPEN. The person who submits adds them in the form, not in this file.

## 8. Traction and growth

OPEN. No customers yet.

## 9. Community

OPEN. Join the MultiHopper Builder Community and follow MultiHopper on X.
