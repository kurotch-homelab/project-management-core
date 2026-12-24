#!/bin/sh
set -eu
node --test tests/owner-server.test.mjs
for width in 375 1280; do
  for scheme in light dark; do
    OWNER_WIDTH="$width" OWNER_SCHEME="$scheme" sh packages/core-server/summary/with-demo-db.sh \
      node --test tests/owner-summary.test.mjs
    OWNER_WIDTH="$width" OWNER_SCHEME="$scheme" sh packages/core-server/summary/with-demo-db.sh \
      node --test tests/owner-candidates.test.mjs tests/registration.test.mjs tests/registration-reconciliation.test.mjs
  done
done
