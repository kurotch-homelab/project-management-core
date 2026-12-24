#!/bin/sh
set -eu
failed=0
for width in 375 1280; do
  for scheme in light dark; do
    echo "MCP: ${width}px ${scheme}"
    OWNER_WIDTH="$width" OWNER_SCHEME="$scheme" sh packages/core-server/summary/with-demo-db.sh timeout -k 5s 105s node --test tests/mcp.test.mjs || failed=1
  done
done
exit "$failed"
