# Technical onboarding

What it takes to connect QuietPay to MultiHopper, on devnet and on Solana mainnet-beta. Devnet checks are done, and read-only mainnet checks (`make mainnet-check`) have passed with a live `mh_live_` key. MultiHopper's own guide: https://dev-docs.multihopper.com/quickstart.

## 1. API key

| Environment | Where to create it | Key prefix | Base URL |
| --- | --- | --- | --- |
| Devnet | https://devnet.multihopper.com/developer/dashboard | `mh_test_` | `https://devnet.multihopper.com` |
| Production | https://multihopper.com/developer/dashboard | `mh_live_` | `https://multihopper.com` |

The key goes in the `x-api-key` header, from a server only. `make devnet-check` checks devnet; `make mainnet-check` runs strictly read-only checks against `https://multihopper.com` with zero transfers created.

## 2. Webhook

1. Register the receiver with `POST /api/v1/webhooks`. QuietPay serves the same HMAC-SHA256 handler on both `/api/webhook` (devnet preview) and `/api/webhooks/multihopper` (mainnet onboarding URL).
2. The answer contains the signing secret once. Store it as `MULTIHOPPER_WEBHOOK_SECRET` and do not print it.
3. MultiHopper signs in `x-mh-signature`, while the docs name `x-multihopper-signature`. The receiver checks both against the raw body.
4. `make webhook-check` sends forged and correctly signed requests: forged ones get 401, signed ones 200.

## 3. Environment variables

All environment variables stay on the server. Never give them a `VITE_` prefix, because Vite puts those in the browser bundle.

### Devnet preview (default)

| Variable | Value |
| --- | --- |
| `MULTIHOPPER_CLUSTER` | `devnet` (or unset) |
| `MULTIHOPPER_BASE_URL` | `https://devnet.multihopper.com` |
| `MULTIHOPPER_API_KEY` | The `mh_test_` key |
| `MULTIHOPPER_WEBHOOK_SECRET` | The devnet webhook signing secret |

### Mainnet-beta live mode

All four core flags must match, otherwise live payouts stay off (`403`):

| Variable | Value |
| --- | --- |
| `MULTIHOPPER_CLUSTER` | `mainnet-beta` |
| `MULTIHOPPER_ALLOW_LIVE` | `true` |
| `MULTIHOPPER_BASE_URL` | `https://multihopper.com` |
| `MULTIHOPPER_API_KEY` | The `mh_live_` key |
| `MULTIHOPPER_WEBHOOK_SECRET` | The mainnet webhook signing secret |
| `MULTIHOPPER_OWN_WALLETS` | Comma-separated QuietPay and rewards wallet addresses blocked from receiving payouts |
| `SOLANA_RPC_URL` | Optional dedicated Solana mainnet RPC URL (defaults to `https://api.mainnet-beta.solana.com`) |

## 4. Payout server options

[`PayoutService`](../packages/payout-core/src/server/service.ts#L61) takes these when it starts:

- `ownWallets`: every wallet the operator controls, including the rewards wallet. A live payout to one of them is refused.
- `matcher`: `new OnchainPayoutMatcher(new SolanaRpc({ url }))`, with an endpoint for the same network as the API key. The address usually contains a key, so treat it as a secret.
- `usdcMint`: can stay empty, because it follows the environment.

## 5. Production only

- The rewards wallet has to be registered and has to hold more than the rent-exempt minimum of 890,880 lamports. Below that, `MH_091` stops the payout until it is topped up.
- Register the mainnet webhook (`https://quietpay-multihopper.vercel.app/api/webhooks/multihopper`) via `POST /api/v1/webhooks` if `GET /api/v1/webhooks` returns `items: []`, then save the returned secret into Vercel `MULTIHOPPER_WEBHOOK_SECRET`.
- MultiHopper has to name the integration identifier that ties transfers to this product.
- After the first small mainnet pilot payout, compare the ledger with `GET /api/v1/usage`. If they differ, the smaller figure counts.

## 6. Still not built yet

The Postgres version of the ledger ([design](BATCH-STORE.md)). Wallet signing via Phantom (`buildMultiHopperDepositTx`) and the serverless mainnet endpoints (`api/config.ts`, `api/payouts.ts`, `api/webhooks/multihopper.ts`) are implemented and tested locally, and remain off until mainnet env vars are set in Vercel.
