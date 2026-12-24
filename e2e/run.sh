#!/bin/sh
# Each viewport starts from the same empty database.
set -eu
for width in 375 1280; do
  for scheme in light dark; do
    DEMO_WIDTH="$width" DEMO_SCHEME="$scheme" sh packages/core-server/summary/with-demo-db.sh \
      node --test e2e/http-demo.test.mjs
  done
done
