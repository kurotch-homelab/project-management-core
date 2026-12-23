#!/bin/sh
# Run after npm ci and npm run build.
set -eu

root=$(CDPATH= cd -- "$(dirname -- "$0")/../../.." && pwd)
scratch=$(mktemp -d)
trap 'rm -rf "$scratch"' EXIT

cd "$root"
archive=$(npm pack --workspace @project-management/domain --pack-destination "$scratch" --silent)
tar -tzf "$scratch/$archive"
cd "$scratch"
npm install --prefix "$scratch" --no-save --package-lock=false --ignore-scripts --no-audit --no-fund "./$archive"

cp "$root/packages/domain/test/packed-consumer.mts.in" consumer.mts
"$root/node_modules/.bin/tsc" --ignoreConfig --noEmit --strict --target es2023 --module nodenext \
  --typeRoots "$root/node_modules/@types" --types node consumer.mts
node consumer.mts
