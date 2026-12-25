# QuietPay

Pay a team, a prize list or a group of creators from one CSV. The design: up to 20 people receive USDC on Solana from one payment, each with a receipt that shows only their own payment. Routing runs on [MultiHopper](https://dev-docs.multihopper.com).

**State today:** Devnet quote and webhook preview. Live mainnet payouts are off on this preview; persistent database storage is not built yet.

**Live preview: [quietpay-multihopper.vercel.app](https://quietpay-multihopper.vercel.app)**. Load the sample, then press "Get a live quote": the server asks MultiHopper's devnet and shows its answer. Mainnet-beta mode (Phantom v0 deposit transaction signing, `/api/payouts`, `/api/webhooks/multihopper`) is built behind `MULTIHOPPER_CLUSTER=mainnet-beta` and `MULTIHOPPER_ALLOW_LIVE=true`.

**Production volume: $0.** The API client has passed 11 devnet checks and 10 read-only mainnet checks with a real live key (`isTestMode: false`, zero transfers created). No transfer has been paid yet and nothing has been submitted.

## Challenge requirements and evidence

In quotes: the words of the [Build & Route Challenge](https://superteam.fun/earn/listing/multihopper-build-and-route-challenge-up-to-dollar50000-revenue-share-1/), judging rules first, then what to submit.

| Requirement | Evidence today | State |
| --- | --- | --- |
| "Ship a working Solana product integrating MultiHopper and complete production onboarding." | [Live site](https://quietpay-multihopper.vercel.app), [`MultiHopperClient`](packages/payout-core/src/server/client.ts#L162), [`PayoutService`](packages/payout-core/src/server/service.ts#L61), [`buildMultiHopperDepositTx`](packages/payout-core/src/solana-tx.ts#L140), 11 devnet checks in [devnet-check.json](bench/devnet-check.json), 10 read-only mainnet checks in [mainnet-check.json](bench/mainnet-check.json) | Mainnet API key verified read-only; mainnet-beta wallet flow built locally, not yet enabled on hosted preview: [steps](docs/ONBOARDING.md) |
| "Generate at least $100,000 qualifying volume per product during the common measurement window with the product that has MultiHopper in it." | [`ledgerVolume`](packages/payout-core/src/volume.ts#L58), compared with MultiHopper's usage report by [`reconcile`](packages/payout-core/src/volume.ts#L94) | $0 of $100,000. Does not qualify yet |
| "Pass functionality, security and genuine-usage review." | `make test`: 220 tests. Live [`webhookResponse`](packages/payout-core/src/server/hosted.ts#L162), devnet webhook ID 698: forged 401, signed 200, in [webhook-check.json](bench/webhook-check.json) | Ready for a functionality and security review. No genuine usage yet |
| "Rank by verified, fee-adjusted transaction volume. Product quality and repeat usage break ties." | [`qualifyingVolumeRaw`](packages/payout-core/src/volume.ts#L12). 71 browser checks at desktop and phone width, in [web-check.json](bench/web-check.json) | Nothing to rank yet |
| "Exclude failed, refunded, free, devnet, circular and prize-farming activity." | [`exclusionReason`](packages/payout-core/src/volume.ts#L40), [`SelfDealingError`](packages/payout-core/src/server/service.ts#L26) | Built and tested |
| "Live product URL and a short demo video." | [Live site](https://quietpay-multihopper.vercel.app), [demo video](https://youtu.be/VDXfKqJYsVw) under 2 minutes, [silent copy](docs/demo/quietpay-v1-silent-1080p.mp4), [captions](docs/demo/quietpay-v1-silent-1080p.srt), [stills](docs/demo/contact-sheet.png) | Devnet preview only |
| "Description of the user problem and your MultiHopper integration." | [Submission draft](docs/SUPERTEAM-SUBMISSION-DRAFT.md), [API notes](docs/MULTIHOPPER-API.md) | Draft, not submitted |
| "Repository or review access and technical documentation." | This public repository. `make test` runs offline | Ready |
| "Registered integration identifier and verifiable transaction evidence." | None | Needs production onboarding |
| "Qualifying-volume summary, genuine customer/use-case evidence and contact details." | None | No production volume and no customers |
| "Provide traction metrics and growth stats" | None | No customers yet |
| "Join the MultiHopper Builder Community" and "Follow us on X" | None | Not done |

Measured by `make verify`, `make web-check`, `make devnet-check`, `make mainnet-check` and `make webhook-check`: 220 tests, 71 browser checks, 11 devnet checks, 10 mainnet read-only checks, 7 webhook checks, none skipped.

## Scope & Limitations

- **Checked on devnet and mainnet:** quotes, payment requests (devnet), refusals, signed webhooks, and read-only mainnet API checks (`isTestMode: false`, 0 transfers created). **Built, gated off on public preview:** Phantom wallet signing and mainnet-beta deposit execution (`MULTIHOPPER_CLUSTER=mainnet-beta` + `MULTIHOPPER_ALLOW_LIVE=true`). **Not built yet:** persistent database storage.
- Nothing was paid on devnet, so delivery and refunds follow the docs and a local imitation of the API, corrected on 2026-12-24 to match [real devnet answers](docs/MULTIHOPPER-API.md). Two kinds of real webhook have arrived and passed the signature check: `transfer.quote_created` (v1) and `solana_transfer.payment_window_closed` (v2).
- The payout on the web page is a sample. Only the live quote and the webhook receiver run on the server. The receiver checks the signature, answers and keeps nothing.
- Routing reduces casual linkability; public-chain history remains visible. It does not make anyone anonymous. MultiHopper has not published an audit report, and QuietPay has not had an outside security review.
- The ledger is one append-only file used by one process. The interface for a database, its contract tests and the [table design](docs/BATCH-STORE.md) exist; the database version does not.
- MultiHopper does not document how long an `Idempotency-Key` is remembered, so `resume` looks the transfer up before it sends again. The list shows only the newest 100 transfers. If newer ones hide the payout, `resume` stops and sends nothing.
- The v2 API returns no payout signature per recipient. [`OnchainPayoutMatcher`](packages/payout-core/src/server/payout-matcher.ts#L27) looks for one finalized transaction with the right account, token, amount and time. It has only run against a mock RPC, does not check the sender, and leaves the receipt blank when two transactions fit.

## Guards, each with a test that tries to break it

| Guard | Code | Test |
| --- | --- | --- |
| (a) One `external_id` is paid once, also after a crash or a lost answer | [`reserve`](packages/payout-core/src/server/ledger.ts#L42) | [`(a) no double payment`](packages/payout-core/test/service.test.ts#L34) |
| (b) A forged webhook gets 401 and changes nothing | [`verifyWebhook`](packages/payout-core/src/server/webhook.ts#L17) | [`(b) forged webhooks`](packages/payout-core/test/service.test.ts#L111) |
| (c) A screening refusal never shows as completed | [`transition`](packages/payout-core/src/status.ts#L161) | [`(c) screening refusal`](packages/payout-core/test/service.test.ts#L154) and the browser check |
| (d) Test, failed, refunded and EVM transfers count as $0 | [`exclusionReason`](packages/payout-core/src/volume.ts#L40) | [`(d) keeps excluded transfers`](packages/payout-core/test/volume.test.ts#L46) |
| (e) Real money never goes back to the payer, the refund wallet or us | [`SelfDealingError`](packages/payout-core/src/server/service.ts#L26) | [`money sent back to the payer`](packages/payout-core/test/service.test.ts#L216) |

## Run it

Needs Node 22.18 or newer and pnpm 11.

```sh
make install
pnpm exec playwright install chromium   # once, for web-check
make all
pnpm dev                                # the sample interface
```

| Command | What it does |
| --- | --- |
| `make test` | Unit and flow tests, offline |
| `make lint` | ESLint with zero warnings, then the TypeScript compiler |
| `make hygiene` | Looks for dashes, home paths, private names, emails and secrets in files and commit messages |
| `make verify` | Runs the flow end to end, writes `bench/results.json`, checks this page and `submission.yaml` against it |
| `make web-check` | Builds the page, drives it at 1440 and 390 px, saves screenshots |
| `make devnet-check` | Real calls to MultiHopper's devnet. Needs `MULTIHOPPER_API_KEY` with an `mh_test_` key. Creates one payment request and never pays it. Not part of `make all` |
| `make mainnet-check` | Strictly read-only calls to MultiHopper's mainnet (`https://multihopper.com`). Needs `MULTIHOPPER_API_KEY` with an `mh_live_` key. Creates zero transfers and writes `bench/mainnet-check.json`. Not part of `make all` |
| `make webhook-check` | Real requests to the live webhook receiver. Without keys it sends two forgeries; with both devnet keys it runs all 7 checks and asks MultiHopper for an event of its own |
| `make demo` | Records the demo video again from the live site and real command output |

## How a payout works

Steps 1 to 3 have run on devnet up to the payment. Steps 4 and 5 have only run against the local imitation of the API.

1. The CSV is checked: 20 people at most, valid Solana wallets, no repeated `external_id`, 10,000 USDC per person and 50,000 USDC per file.
2. Every `external_id` is written to the ledger before MultiHopper is called. A second file with the same id stops here. With real money, so does a file that pays the payer, the refund wallet or a QuietPay wallet.
3. MultiHopper returns one payment address. The payer sends one payment to it. QuietPay never receives a private key, and there is no wallet signing in the interface yet.
4. MultiHopper screens the wallets, routes the money and pays each person.
5. A signed webhook tells QuietPay to look again. The status itself always comes from the API, never from the event.

## What it costs

For the five-person sample, 4,415.00 USDC delivered:

| Item | Amount |
| --- | --- |
| Routing fee, 0.5% | 22.075 USDC, of which QuietPay's partner share is 11.0375 USDC |
| The payer sends | 4,437.075 USDC |
| Screening | $0.04 for the payer and for each recipient, paid in SOL |
| Hop fee | $0 up to $50, then rising to 0.002 SOL per hop from $500 |

These are the published v2 prices. The quote MultiHopper returns is the final one. On devnet it was higher for the same file: 9 screens instead of 6, because each hop wallet is screened too, plus rent for each recipient's new USDC account. Whether production does the same is not known yet.

## How volume is counted

`qualifying_volume_usd = collected_percentage_fees_usd / 0.0025`

"Collected" is the 0.25% MultiHopper keeps, not the 0.5% the customer pays. Using the full fee would double the figure, so the result is also capped at the amount delivered. Our ledger is compared with `GET /api/v1/usage`; the smaller figure is used and any gap raises a warning. Without a usage report the claim is $0.

## Layout

| Path | Contents |
| --- | --- |
| `packages/payout-core` | CSV checks, fees, statuses, volume, receipts. `/server` adds the API client, ledger, payout service, webhooks and the on-chain payout matcher |
| `apps/web` | The interface: Vite, React, TypeScript |
| `api` | Vercel functions: `GET /api/config`, `GET /api/quote`, `GET/POST /api/payouts` (mainnet-beta live mode only), `POST /api/webhook` and `POST /api/webhooks/multihopper` |
| `docs` | [API notes](docs/MULTIHOPPER-API.md), [ledger on Postgres](docs/BATCH-STORE.md), [technical onboarding](docs/ONBOARDING.md), [submission draft](docs/SUPERTEAM-SUBMISSION-DRAFT.md), screenshots, demo video |
| `submission.yaml` | The official submission fields and which are still empty |
