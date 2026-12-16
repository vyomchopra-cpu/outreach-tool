#!/usr/bin/env bash
# Deploy the admin console only, to its existing URL (never a new deployment).
# Run the tests first; stops if any fail or if the live deployment is not the console URL you use.
set -euo pipefail
cd "$(dirname "$0")/.."

EXPECT="AKfycbzkVMxLpWszLRqL9ec9M3LNI0wRUtTAwadZ6eEoHxoQWuia_B6XEiObHlT5Smq3bsY"

bash scripts/sync-shared.sh >/dev/null
node test/qa.mjs | tail -1
cd admin
id=$(npx --no-install clasp list-deployments | grep -v '@HEAD' | grep -o 'AKfy[A-Za-z0-9_-]*' | head -1)
[ "$id" = "$EXPECT" ] || { echo "Live deployment $id is not the console URL you use — stopping."; exit 1; }
npx --no-install clasp push --force
npx --no-install clasp deploy --deploymentId "$id" --description "Open rate on Home and Campaigns; finish dates in India time"
echo "Console deployed."
