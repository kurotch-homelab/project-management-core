#!/bin/sh
# Run in a disposable Linux checkout after npm ci and installing Chromium.
set -eu
archive=${1:?pass the output OCI archive path}
scratch=$(mktemp -d)
trap 'rm -rf "$scratch"' EXIT
test "$(id -u)" != 0
export PYTHONDONTWRITEBYTECODE=1
python3 -m unittest discover -v -s sdk
./node_modules/.bin/tsc -b --force packages/core-server
python3 sdk/image.py build "$archive"
mkdir "$scratch/app"
python3 sdk/image.py verify "$archive"
# Resolve the checked image through a standard OCI transport, independently of the producer.
mkdir "$scratch/layout"
tar -xf "$archive" -C "$scratch/layout"
skopeo inspect --raw "oci:$scratch/layout:core-sdk" > "$scratch/manifest.json"
layer=$(python3 -c 'import json, sys; print(json.load(sys.stdin)["layers"][0]["digest"])' < "$scratch/manifest.json")
tar -xzf "$scratch/layout/blobs/sha256/${layer#sha256:}" -C "$scratch/app"
# Stage only the HTTP/browser test driver and its registry dependencies outside the application's tree.
mkdir "$scratch/driver"
cp --parents sdk/smoke.mjs tests/owner-server.mjs tests/owner-candidates.test.mjs tests/foreground.mjs tests/deadline.mjs \
  tests/owner-summary-clock.mjs packages/core-server/summary/with-demo-db.sh packages/core-server/test/owner-fixture.ts \
  packages/core-server/test/owner-http.mjs tests/controls.mjs tests/composition.test.mjs \
  "$scratch/driver"
mkdir "$scratch/driver/node_modules"
cp -R node_modules/playwright-core node_modules/jose "$scratch/driver/node_modules/"
mkdir "$scratch/driver/node_modules/@project-management"
ln -s "$scratch/app/node_modules/@project-management/core-server" "$scratch/driver/node_modules/@project-management/core-server"
cp sdk/store-consumer.mts "$scratch/app/store-consumer.mts"
cp tests/composition/extensions.ts "$scratch/extensions.ts"
export SDK_REVISION=$(git rev-parse HEAD)
cd "$scratch/app"
unset NODE_PATH NODE_OPTIONS
# The cache is populated by the locked public dependencies from npm ci.
npm ci --offline --ignore-scripts --no-audit --no-fund
./node_modules/.bin/tsc --noEmit -p tsconfig.json
npm run build
./node_modules/.bin/tsc -p apps/server/tsconfig.json --noEmit --skipLibCheck false
./node_modules/.bin/tsc --ignoreConfig --noEmit --strict --skipLibCheck false --module nodenext \
  --target es2023 --types node store-consumer.mts
node store-consumer.mts
node --test "$scratch/driver/sdk/smoke.mjs"
DEMO_MIGRATIONS_DIR="$scratch/app/node_modules/@project-management/core-server" \
  sh "$scratch/driver/packages/core-server/summary/with-demo-db.sh" node --test "$scratch/driver/tests/owner-candidates.test.mjs"
# A composition replaces exactly one file and builds the same Web again.
cp "$scratch/extensions.ts" apps/web/src/extensions.ts
./node_modules/.bin/tsc --noEmit -p tsconfig.json
npm run build
COMPOSED_WEB="$scratch/app/apps/web/dist" node --test "$scratch/driver/tests/composition.test.mjs"
