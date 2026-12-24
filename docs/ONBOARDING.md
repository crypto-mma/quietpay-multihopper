# Technical onboarding

What it takes to connect QuietPay to MultiHopper, on devnet and in production. The devnet part is done. The production part has not been started. MultiHopper's own guide: https://dev-docs.multihopper.com/quickstart.

## 1. API key

| Environment | Where to create it | Key prefix | Base URL |
| --- | --- | --- | --- |
| Devnet | https://devnet.multihopper.com/developer/dashboard | `mh_test_` | `https://devnet.multihopper.com` |
| Production | https://multihopper.com/developer/dashboard | `mh_live_` | `https://multihopper.com` |

The key goes in the `x-api-key` header, from a server only. `make devnet-check` tries a devnet key with real calls. It creates one payment request and never pays it.

## 2. Webhook

1. Register the receiver with `POST /api/v1/webhooks`. For the hosted preview that is `https://quietpay-multihopper.vercel.app/api/webhook`.
2. The answer contains the signing secret once. Store it as a secret and do not print it.
3. Devnet signs in the `x-mh-signature` header, while the docs name `x-multihopper-signature`. The receiver reads both.
4. `make webhook-check` sends forged and correctly signed requests: forged ones get 401, signed ones 200.

## 3. Environment variables

The hosted preview reads three, all on the server:

| Variable | Value |
| --- | --- |
| `MULTIHOPPER_BASE_URL` | `https://devnet.multihopper.com`. The preview refuses any other address |
| `MULTIHOPPER_API_KEY` | The `mh_test_` key |
| `MULTIHOPPER_WEBHOOK_SECRET` | The signing secret from step 2 |

Never give them a `VITE_` prefix, because Vite puts those in the page.

## 4. Payout server options

[`PayoutService`](../packages/payout-core/src/server/service.ts#L61) takes these when it starts:

- `ownWallets`: every wallet the operator controls, including the rewards wallet. A live payout to one of them is refused.
- `matcher`: `new OnchainPayoutMatcher(new SolanaRpc({ url }))`, with an endpoint for the same network as the API key. The address usually contains a key, so treat it as a secret.
- `usdcMint`: can stay empty, because it follows the environment.

## 5. Production only

- The rewards wallet has to be registered and has to hold more than the rent-exempt minimum of 890,880 lamports. Below that, `MH_091` stops the payout until it is topped up.
- MultiHopper has to name the integration identifier that ties transfers to this product.
- After the first payout, compare the ledger with `GET /api/v1/usage`. If they differ, the smaller figure counts.

## 6. Not built yet

Wallet signing, a hosted server that creates payouts, and the Postgres version of the ledger ([design](BATCH-STORE.md)). No devnet transfer has been paid either: `make devnet-check` covers the calls up to the payment.
