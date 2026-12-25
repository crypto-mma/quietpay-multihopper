.PHONY: install test lint hygiene verify web-check devnet-check mainnet-check webhook-check demo all

install:
	pnpm install --frozen-lockfile

# Offline. Starts a local fake of the MultiHopper API; needs no key.
test:
	pnpm test

lint:
	pnpm lint

# Dashes, home paths, names, emails and secrets, in files and commit messages.
hygiene:
	node scripts/hygiene.mjs

# Runs the payout flow end to end, writes bench/results.json, then checks README and submission.yaml against it.
verify:
	node scripts/verify.mjs

# Real browser at 1440 and 390 px. Writes docs/screenshots. First time: pnpm exec playwright install chromium
web-check:
	pnpm build
	node scripts/web-check.mjs

# Real calls to devnet.multihopper.com. Needs MULTIHOPPER_API_KEY (mh_test_). Pays nothing, signs nothing. Not part of "all".
devnet-check:
	node scripts/devnet-check.mjs

# Strictly read-only calls to multihopper.com. Needs MULTIHOPPER_API_KEY (mh_live_). Creates zero transfers. Not part of "all".
mainnet-check:
	node scripts/mainnet-check.mjs

# Real requests to the hosted webhook receiver. Without keys: the forged ones. With MULTIHOPPER_API_KEY and
# MULTIHOPPER_WEBHOOK_SECRET (devnet): everything, plus one unpaid devnet quote. Not part of "all".
webhook-check:
	node scripts/webhook-check.mjs

# Records the silent demo video from the live site into docs/demo. Needs both devnet keys, ffmpeg, jq and the Vercel CLI.
demo:
	node scripts/record-demo.mjs

all: test lint web-check verify hygiene
