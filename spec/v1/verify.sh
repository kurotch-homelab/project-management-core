#!/bin/sh
set -eu

spec_dir=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
tools_dir=$(mktemp -d)
trap 'rm -rf "$tools_dir"' EXIT
npm install --prefix "$tools_dir" --no-save --package-lock=false --ignore-scripts --no-fund --no-audit \
  openapi-typescript@7.13.0 typescript@5.9.3 ajv@8.20.0 ajv-formats@3.0.1 yaml@2.9.1

"$tools_dir/node_modules/.bin/openapi-typescript" "$spec_dir/openapi.yaml" -o "$tools_dir/api.d.ts"
cp "$spec_dir/../../packages/core-web/candidates/report.ts" "$tools_dir/candidate-view.ts"
cp "$spec_dir/typecheck.ts" "$tools_dir/typecheck.ts"
NODE_PATH="$tools_dir/node_modules" node "$spec_dir/verify-examples.cjs" "$tools_dir/examples.ts"
"$tools_dir/node_modules/.bin/tsc" --noEmit --strict --target es2022 --module node16 \
  "$tools_dir/typecheck.ts" "$tools_dir/examples.ts"
echo "Generated API types compile with the client, server and JSON examples."
