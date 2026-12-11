#!/usr/bin/env bash
# Puts the open-tracking pixel on a hostname you own, then proves it serves a real GIF.
#
#   bash scripts/enable-tracking.sh t.your-domain.com
#
# Before you run it (it cannot do these for you):
#   1. The domain is registered and added to your Cloudflare account (free plan).
#   2. You have run `npx wrangler login` once and clicked Allow in the browser.
#
# It stops after the pixel is verified. Pointing the tool at it (TRACKING_PIXEL_BASE) and redeploying
# is a separate, deliberate step — mail only changes once you say so.
set -euo pipefail
cd "$(dirname "$0")/../tracking-worker"

HOST="${1:-}"
[[ "$HOST" =~ ^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+$ ]] \
  || { echo "Usage: bash scripts/enable-tracking.sh t.your-domain.com"; exit 1; }
if [[ "$HOST" == *moveinsync.com && "${FORCE:-}" != "1" ]]; then
  echo "Refusing a moveinsync.com host: a tracking-reputation problem would touch your real mail domain."
  echo "Use a separate domain, or re-run with FORCE=1 if IT has agreed to this."; exit 1
fi

echo "== 1/4 checking Cloudflare login"
npx --yes wrangler whoami >/dev/null 2>&1 || { echo "Not logged in. Run:  cd tracking-worker && npx wrangler login   (click Allow), then re-run this."; exit 1; }

echo "== 2/4 pointing the worker at $HOST"
# only the routes line changes; GATEWAY_URL is already the live gateway
sed -i '' -E "s|pattern = \"[^\"]*\"|pattern = \"$HOST\"|" wrangler.toml
grep -n "pattern\|GATEWAY_URL" wrangler.toml

echo "== 3/4 deploying"
npx --yes wrangler deploy

echo "== 4/4 verifying (DNS and the certificate can take a few minutes — retrying)"
URL="https://$HOST/o.gif?px=00000000000000000000000000000000"
for i in 1 2 3 4 5 6 7 8 9 10 11 12; do
  OUT=$(curl -s -o /dev/null -D - --max-time 10 "$URL" 2>/dev/null || true)
  if echo "$OUT" | head -1 | grep -q " 200" && echo "$OUT" | grep -qi "content-type: image/gif"; then
    echo "OK — $HOST serves a real image/gif."
    echo "Next: tell Claude the hostname; it sets TRACKING_PIXEL_BASE=https://$HOST/o.gif and redeploys."; exit 0
  fi
  echo "  not ready yet (attempt $i/12)…"; sleep 20
done
echo "Deployed, but https://$HOST did not answer with a GIF after ~4 minutes. Check the domain is active in Cloudflare, then re-run."; exit 1
