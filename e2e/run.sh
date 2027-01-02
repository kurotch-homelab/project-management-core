#!/bin/sh
# Each viewport starts from the same empty database.
set -eu
sh packages/core-server/summary/with-demo-db.sh node --test e2e/report-drafts.test.mjs
sh packages/core-server/summary/with-demo-db.sh node --test e2e/report-generation.test.mjs
sh packages/core-server/summary/with-demo-db.sh node --test e2e/report-edits.test.mjs
sh packages/core-server/summary/with-demo-db.sh node --test e2e/report-parts.test.mjs
sh packages/core-server/summary/with-demo-db.sh node --test e2e/report-fields.test.mjs
for width in 375 1280; do
  for scheme in light dark; do
    for suite in e2e/http-demo.test.mjs e2e/delayed-contracts.test.mjs e2e/saved-focus.test.mjs e2e/restored-row.test.mjs e2e/scoped-contract.test.mjs; do
      DEMO_WIDTH="$width" DEMO_SCHEME="$scheme" sh packages/core-server/summary/with-demo-db.sh \
        node --test "$suite"
    done
  done
done
