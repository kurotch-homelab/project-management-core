#!/bin/sh
set -eu

spec=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
scratch=$(mktemp -d)
trap 'rm -rf "$scratch"' EXIT
npm install --prefix "$scratch" --no-save --package-lock=false --ignore-scripts --no-fund --no-audit \
  openapi-typescript@7.13.0 typescript@5.9.3 ajv@8.20.0 ajv-formats@3.0.1
"$scratch/node_modules/.bin/openapi-typescript" "$spec/openapi.yaml" -o "$scratch/api.d.ts"
NODE_PATH="$scratch/node_modules" node "$spec/verify.cjs" "$scratch/examples.ts"
NODE_PATH="$scratch/node_modules" node "$spec/verify-v2.cjs" "$scratch/examples-v2.ts"
"$scratch/node_modules/.bin/openapi-typescript" "$spec/reports.openapi.yaml" -o "$scratch/reports-api.d.ts"
NODE_PATH="$scratch/node_modules" node "$spec/verify-reports.cjs" "$scratch/examples-reports.ts"
"$scratch/node_modules/.bin/tsc" --noEmit --strict --target es2022 --module node16 "$scratch/examples.ts" "$scratch/examples-v2.ts" "$scratch/examples-reports.ts"
echo "Sync examples match the generated request and response types."
