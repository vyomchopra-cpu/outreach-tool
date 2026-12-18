#!/usr/bin/env bash
# Deploy the gateway, the agent and the console, each to its existing URL (never a new deployment).
# Everything is checked first. It stops before changing anything if a test fails, if the tracking
# address does not serve a real image, or if a project's live deployment is not the one listed here.
set -euo pipefail
cd "$(dirname "$0")/.."

NOTE="${1:-Open tracking image served from links.moveinsync.com}"
GATEWAY_ID="AKfycbyLM5Wyr9S_isiYbk1MPMKT3XMzjgg9r6pXBXKIQhbz7xlnScOVZwnaK14jX9DZTunA"
AGENT_ID="AKfycbxP0ae8lcMhVYJg4dp5VeSYZAr7_benBZ3zF4CTTFGTyZAA2RhkwD9u-9epCZpGmqkt"
ADMIN_ID="AKfycbzkVMxLpWszLRqL9ec9M3LNI0wRUtTAwadZ6eEoHxoQWuia_B6XEiObHlT5Smq3bsY"

id_for() {
  case "$1" in
    gateway) echo "$GATEWAY_ID" ;;
    agent) echo "$AGENT_ID" ;;
    admin) echo "$ADMIN_ID" ;;
  esac
}

# 1. Tests
bash scripts/sync-shared.sh >/dev/null
results=$(node test/qa.mjs) || { echo "$results" | grep '^FAIL' || true; echo "Tests failed — nothing was deployed."; exit 1; }
echo "$results" | tail -1

# 2. The tracking address must answer with a real image (no id is sent, so no open is recorded)
pixel=$(sed -n "s/^const TRACKING_PIXEL_BASE = '\(.*\)';.*/\1/p" shared/Config.gs)
if [ -n "$pixel" ]; then
  answer=$(curl -sS -m 20 -o /dev/null -w '%{http_code} %{content_type}' "$pixel") || answer="no answer"
  [ "$answer" = "200 image/gif" ] || { echo "$pixel answered \"$answer\", not a real image — nothing was deployed."; exit 1; }
  echo "Tracking image: OK ($pixel)"
  # Rotated addresses (PIXEL_ROTATE): the pixel service must answer them before any mail carries one. An id of zeros
  # matches no send, so nothing is recorded.
  if grep -q "^const PIXEL_ROTATE = true;" shared/Config.gs; then
    rotated="${pixel%/o.gif}/a/00000000000000000000000000000000/logo.png"
    answer=$(curl -sS -m 20 -o /dev/null -w '%{http_code} %{content_type}' "$rotated") || answer="no answer"
    [ "$answer" = "200 image/png" ] || { echo "$rotated answered \"$answer\": the pixel service does not serve rotated addresses yet (deploy it first) — nothing was deployed."; exit 1; }
    echo "Rotated tracking image: OK"
  fi
fi

# 3. All three live deployments must be the known ones
for p in gateway agent admin; do
  live=$(cd "$p" && npx --no-install clasp list-deployments)
  case "$live" in
    *"$(id_for "$p")"*) ;;
    *) echo "$p: its live deployment is not the known one — nothing was deployed."; exit 1 ;;
  esac
done

# 4. Deploy
for p in gateway agent admin; do
  (cd "$p" && npx --no-install clasp push --force && npx --no-install clasp deploy --deploymentId "$(id_for "$p")" --description "$NOTE")
  echo "Deployed: $p"
done
echo "All three deployed."
