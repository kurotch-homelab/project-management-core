#!/bin/sh
# Run from the repository root with with-demo-db.sh and GNU timeout.
set -eu
case "${PGHOST:-}" in /tmp/summary-demo-*) ;; *) echo 'Use with-demo-db.sh' >&2; exit 1 ;; esac
probe=$(mktemp -d ./.row-timeout-XXXXXXXX)
trap 'rm -rf "$probe"' EXIT
# Keep the case and its imports unchanged. Only its HTTP fixture injects a failure.
cp "${1:-e2e/restored-row.test.mjs}" "$probe/restored-row.test.mjs"
cat > "$probe/http-demo.fixture.mjs" <<'JS'
import assert from "node:assert/strict";
import { startDemo as startServer } from "../e2e/http-demo.fixture.mjs";
export { colorScheme, width } from "../e2e/http-demo.fixture.mjs";

export async function startDemo(t) {
  const demo = await startServer(t);
  const { context, origin } = demo;
  const contracts = origin + "/v1/monthly-contracts";
  let saved = false;
  await context.route(contracts, async route => {
    const response = await route.fetch();
    const contract = await response.json();
    assert.equal(route.request().method(), "PUT");
    assert.equal(response.status(), 200);
    assert.equal(contract.version, 2);
    saved = true;
    console.log("A社 PUT 200, version 2");
    await route.fulfill({ response });
  });
  await context.route(contracts + "?month=2025-12", async route => {
    if (!saved) return route.fallback();
    saved = false;
    await route.fulfill({ status: 503 });
    console.log("Post-save monthly GET returned 503 before forwarding");
  });
  return demo;
}
JS

start=$(date +%s%3N)
status=0
DEMO_WIDTH=375 DEMO_SCHEME=light timeout -k 3s 25s node --test \
  --test-name-pattern='filtered rows that stay absent' "$probe/restored-row.test.mjs" > "$probe/result" 2>&1 || status=$?
elapsed=$(( $(date +%s%3N) - start ))
cat "$probe/result"
row=$(psql -XAt -p 5432 -U summary_demo -d summary_demo -v ON_ERROR_STOP=1 \
  -c "SELECT minimum_seconds, maximum_seconds, version FROM monthly_contracts WHERE client_id = 'a' AND month = '2025-12'")
printf 'Case exit %s after %s ms; stored A社 row %s\n' "$status" "$elapsed" "$row"
test "$row" = '133200|216000|2'
grep -Fq 'A社 PUT 200, version 2' "$probe/result"
grep -Fq 'Post-save monthly GET returned 503 before forwarding' "$probe/result"
test "$status" -eq 1
grep -Fq 'Timed out waiting for monthly GET after saving (A社, 2025-12)' "$probe/result"
