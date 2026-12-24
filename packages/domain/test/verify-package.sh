#!/bin/sh
# Run after npm ci and npm run build.
set -eu

root=$(CDPATH= cd -- "$(dirname -- "$0")/../../.." && pwd)
scratch=$(mktemp -d)
trap 'rm -rf "$scratch"' EXIT

cd "$root"
archive=$(npm pack --workspace @project-management/domain --pack-destination "$scratch" --silent)
cd "$scratch"
for entry in time contracts candidates forecast; do
  printf 'package/dist/%s/index.js\npackage/dist/%s/index.d.ts\n' "$entry" "$entry"
done > expected-files
printf '%s\n' package/package.json package/LICENSE >> expected-files
LC_ALL=C sort -o expected-files expected-files
tar -tzf "$archive" | LC_ALL=C sort > packed-files
diff -u expected-files packed-files
tar -xOzf "$archive" package/LICENSE > packed-license
cmp "$root/LICENSE" packed-license
npm install --prefix "$scratch" --no-save --package-lock=false --ignore-scripts --no-audit --no-fund "./$archive"

cp "$root/packages/domain/test/packed-consumer.mts.in" consumer.mts
"$root/node_modules/.bin/tsc" --ignoreConfig --noEmit --strict --skipLibCheck false --target es2023 --module nodenext \
  --typeRoots "$root/node_modules/@types" --types node consumer.mts
node consumer.mts
echo "All four packed domain entry points passed strict type checking and execution."
