# MultiHopper API notes

Read from the primary sources on 2026-12-23: [developer docs](https://dev-docs.multihopper.com), [challenge page](https://business.multihopper.com/build-and-route/), and a `tools/list` call to the MCP server. Checked on 2026-12-24 with a real test key against devnet.

## v1 and v2 are not the same API

The first plan for QuietPay assumed REST v2 has estimate, prepare and confirm. It does not. The docs list them only under v1.

| Call | Path | Version |
| --- | --- | --- |
| Create | `POST /api/v2/solana/transfers` | v2 |
| Read one | `GET /api/v2/solana/transfers/{transferId}` | v2 |
| List | `GET /api/v2/solana/transfers` | v2 |
| Estimate | `POST /api/v1/transfers/estimate` | v1 |
| Create | `POST /api/v1/transfers` | v1 |
| Prepare unsigned transactions | `POST /api/v1/transfers/{id}/prepare` | v1 |
| Confirm broadcast | `POST /api/v1/transfers/{id}/confirm-broadcast` | v1 |
| Usage | `GET /api/v1/usage?fromDate&toDate` | v1 |

QuietPay pays through v2, because one plain payment covers every recipient. The price comes back in the create response. The v1 calls are in the client too, and usage is needed for volume.

Differences that matter:

- v2 `amount` is what recipients get and the 0.5% comes on top. v1 `amountRaw` is gross and the fee comes out of it.
- Screening costs $0.04 in v2 and 0.002 SOL per wallet in v1. The $0 hop fee up to $50 is v2 pricing.
- v2 `completed` means closed with no recorded outcome. QuietPay shows it as "Closed, needs checking". Only `delivered` means paid.
- v2 reports how many payouts are done, but not a signature for each one. v1 has `destinations[].payoutSignature`.

## Keys and environments

| | Devnet | Production |
| --- | --- | --- |
| Base | `https://devnet.multihopper.com/api` | `https://multihopper.com/api` |
| Keys | `mh_test_` | `mh_live_` and `mh_test_` |

Send the key as `x-api-key`. `Authorization: Bearer` works too. Devnet answered without asking for any other header, so a call is tied to an account by its key alone. A key works only on the deployment that issued it. The USDC mint differs too: devnet refuses the production mint with `MH_122`. Every POST that changes something needs an `Idempotency-Key` of 8 to 64 characters from `[a-zA-Z0-9._-]`.

## Errors

Body: `{ "error": { "code", "message", "requestId" } }`. A path that does not exist answers `{ "message", "error": "Not Found", "statusCode": 404 }` instead; QuietPay reports that as `HTTP_404`.

| Code | HTTP | Meaning | What QuietPay does |
| --- | --- | --- | --- |
| `BAD_REQUEST` | 400 | Not in the docs. A field has the wrong format; the message names it | Marks the payout not created and frees the ids |
| `MH_122` | 400 | The amounts do not add up, or the token mint does not exist on this network | The same |
| `MH_012` | 400 | Amount below minimum. The minimum is not published | Marks the payout not created and frees the ids |
| `MH_040` | 409 | Quote is stale because the fee tier moved. Returned by v1 prepare | Reports it. A new transfer is needed |
| `MH_091` | 503 | Service unavailable. Prepare also returns it when the rewards wallet lacks the rent-exempt minimum | Stops at once, says to top up the rewards wallet and frees the ids. If an earlier try got no answer, it holds them until `resume` |
| `MH_004` | 429 | Rate limit | Waits as long as the `Retry-After` header says. Devnet sent no such header, only "Retry after 51s" in the message, so that is read too |
| `MH_071` | 409 | Same key, different body | Stops and holds the ids |
| `MH_072` | 409 | The first request is still running | Retries with the same key |

Creating transfers is limited to 10 a minute per key, usage to 30.

## Webhooks

The signature is the hex HMAC-SHA256 of the raw body, keyed with the endpoint secret as text. Devnet differs from the docs in three ways, seen on real deliveries on 2026-12-24:

| | Docs | Devnet |
| --- | --- | --- |
| Signature header | `x-multihopper-signature` | `x-mh-signature`. The event name is in `x-mh-event`, not in the body |
| Secret | Starts with `whsec_` | 64 hex characters, no prefix |
| `transferId` in a v1 event | Not described | A number |

The v1 body is flat: `transferId`, `externalId`, `status`, `createdAt`, `expiresAt`, `fundingStrategy`, `supportBundleId`. The v2 `solana_transfer.payment_window_closed` body is flat too: `transferId` (text), `referenceId`, `status`, `amount`, `tokenMint`, `refundAddress`, `at`. It arrived by itself about 30 minutes after an unpaid request, to an endpoint registered without an event list. QuietPay reads both header names. There is no timestamp, so an old event can be replayed. QuietPay treats an event only as a reason to read the transfer again.

v2 events: `solana_transfer.paid`, `solana_transfer.delivered`, `solana_transfer.refunded`, `solana_transfer.payment_window_closed`.

## MCP server

`https://multihopper.com/api/mcp` listed 25 tools:

- Transfers (v1): `estimate_transfer`, `create_transfer`, `prepare_transfer`, `confirm_broadcast`, `get_transfer`, `get_transfer_by_external_id`, `list_transfers`
- Routes: `list_hop_library`, `list_route_templates`, `get_route_template`, `create_route_template`, `update_route_template`, `delete_route_template`
- Account: `get_usage`, `list_chains`
- Solana (v2): `solana_create_transfer`, `solana_get_transfer`, `solana_list_transfers`
- EVM: `evm_quote`, `evm_list_transfers`, `evm_get_transfer`, `evm_create_transfer`, `evm_prepare`, `evm_confirm_broadcast`, `evm_recover`

## Measured on devnet

2026-12-24, with a real `mh_test_` key. `make devnet-check` repeats the main calls and writes [devnet-check.json](../bench/devnet-check.json). No payment request was paid and nothing was signed.

| Call | HTTP | Answer |
| --- | --- | --- |
| `GET /api/v1/usage` | 200 | The documented fields, all zero, `isTestMode: true`. Unpaid requests are not counted |
| The same, no key or a wrong key | 401 | `MH_001` |
| The same, 31st call in a minute | 429 | `MH_004` |
| `POST /api/v1/transfers/estimate` | 200 | Pricing tier by market value, 50 bps, integrator share half of that. `amountRaw` includes the fee: 4,437.075 in gives 22.075 fee and 4,415 delivered |
| `POST /api/v1/transfers` | 200 | `status: "quote"`, `isTest: true` |
| `POST /api/v1/transfers/{id}/prepare` | 200 | `{ transfer, preparedTxs }`, unsigned. Status becomes `awaiting_signature` |
| `POST /api/v2/solana/transfers` | 201 | `awaiting_payment` with `payment`, `fees`, `screening`, `deadline`. Takes 3 to 5 seconds |
| The same key and body again | 200 | The same transfer |
| The same key and body after `payBy` | 200 | Still the first answer: `awaiting_payment` with the old `payBy`. Only a read shows the current status |
| The same key, another body | 409 | `MH_071` |
| A new key, the same `referenceId` | 201 | A second transfer. `referenceId` protects nothing |
| `GET /api/v2/solana/transfers/{id}` | 200 | The same shape. No `progress` before the payment |
| The same, 3 minutes after `payBy`, unpaid | 200 | `payment_window_closed`, without `payment` |
| The same, unknown id | 404 | `MH_121` |
| `GET /api/v2/solana/transfers?limit=100` | 200 | Newest first. `offset`, `cursor` and `referenceId` are ignored, `limit=101` is refused |
| `POST /api/v1/webhooks` | 200 | `id`, `url`, `secret`, `events: null` (all events), `isActive`, `createdAt`. The same `Idempotency-Key` returns the same endpoint, with the secret |
| `GET /api/v1/webhooks` | 200 | The endpoints, without their secrets |
| `GET /api/health` | 404 | There is no health call |

**Where a wallet is needed.** In v2, the payer sends `payment.amount` of USDC and `payment.solAmount` of SOL to `payment.address` within 30 minutes. In v1, the source owner signs the prepared transactions before `confirm-broadcast`. Everything after that point is unmeasured: `in_transit`, `delivered`, refunds and the webhook events that follow a payment.

**The payer may be anyone.** A payer unknown to MultiHopper was accepted, and so was a recipient equal to the payer. QuietPay's own check is what stops money going in a circle.

### Fees: published and measured

| | Docs | Devnet |
| --- | --- | --- |
| Percentage | 0.5% on top | The same |
| Screens | Payer, refund wallet and each recipient. Hop wallets are free | Hop wallets are charged too: 9 screens for 5 people over 3 hops |
| Rounding | Not stated | Each $0.04 screen is rounded up to a whole lamport |
| Hop fee, one recipient | Charged for hops minus one | Charged for every hop |
| Hop fee by amount | $0 up to $50, full from $500 | The same limits, but devnet USDC is valued at a pool price of about $33.84. 1 USDC was free, 3 USDC cost 687,131 lamports, 20 USDC paid the full fee |
| Network | 7,000 lamports for each of hops + recipients + 3 | Hops + recipients + 4 for USDC and SOL |
| New token account | About 0.0015 SOL | 754,475 lamports |

[`previewFees`](../packages/payout-core/src/fees.ts#L71) has both sets of rules. The sample page uses the published prices, because production has not been measured.

## Measured on mainnet (read-only)

2026-12-25, with a real `mh_live_` key against `https://multihopper.com`. `make mainnet-check` repeats the read-only calls and writes [mainnet-check.json](../bench/mainnet-check.json). Zero transfers were created and zero funds moved.

| Call | HTTP | Answer |
| --- | --- | --- |
| `GET /api/health` | 404 | Same as devnet: no health route |
| `GET /api/v1/usage` (no key) | 401 | `MH_001` |
| `GET /api/v1/usage` | 200 | `isTestMode: false`, all counters zero |
| `GET /api/v1/chains` | 200 | Lists `solana` plus mainnet EVM chains (`testnet: false`) |
| `GET /api/v1/webhooks` | 200 | `items: []` (0 v1 webhooks registered yet) |
| `GET /api/v2/solana/transfers?limit=5` | 200 | `transfers: []` |
| `GET /api/v2/solana/transfers/{unknown}` | 404 | `MH_121` |
| `POST /api/v1/transfers/estimate` (5 people, 4,437.075 USDC gross, mainnet mint) | 200 | `isTestMode: false`, `tier: "premium"`, 50 bps (`22.075 USDC` fee, `11.0375 USDC` partner share, `4,415.00 USDC` net), `82,720,582` lamports up front (`22,701,200` refundable), `usdEquivalent: 4436.86` via `onchain_pool` |
| `POST /api/v1/transfers/estimate` (1 person, 10.05 USDC gross, mainnet mint) | 200 | `isTestMode: false`, `tier: "tier_0"`, 50 bps (`0.05 USDC` fee), `0` hop flat fee (confirms $0 hop fee up to $50), `58,848,182` lamports up front (`18,746,000` refundable) |
| `POST /api/v1/transfers/estimate` (devnet USDC mint on mainnet) | 400 | `MH_010` (`Unsupported token mint`) |

## Not in the docs

1. How long an `Idempotency-Key` is remembered.
2. The bodies of the v2 webhook events. `payment_window_closed` has been seen; `paid`, `delivered` and `refunded` have not.
3. Whether paid v2 transfers are included in `GET /api/v1/usage`.
4. The minimum amount behind `MH_012`.
5. How to read past the newest 100 transfers in the v2 list. On devnet there is no way.
6. How to tell the two meanings of `MH_091` apart. QuietPay treats both as the rewards wallet.
7. Whether production charges like the docs or like devnet.
