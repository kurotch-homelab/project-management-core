#!/bin/sh
# Run from the repository root, after npm run build. All data and sockets are temporary.
set -eu
if ! command -v initdb >/dev/null; then PATH="$(pg_config --bindir):$PATH"; export PATH; fi
demo_dir=$(mktemp -d /tmp/summary-demo-XXXXXXXX)
started=false
pg_tool() {
  env -i PATH="$PATH" LD_LIBRARY_PATH="${LD_LIBRARY_PATH:-}" LANG=C \
    PGHOST="$demo_dir" PGPORT=5432 PGUSER=summary_demo PGDATABASE=summary_demo PGPASSFILE=/dev/null "$@"
}
cleanup() {
  if [ "$started" = true ]; then pg_tool pg_ctl -w -D "$demo_dir/data" -m immediate stop >/dev/null; fi
  rm -rf "$demo_dir"
}
trap cleanup EXIT
trap 'exit 1' INT TERM
export PGHOST="$demo_dir" PGPASSFILE=/dev/null
unset PGPASSWORD
pg_tool initdb -D "$demo_dir/data" -U summary_demo -A trust --no-locale -E UTF8 >/dev/null
printf "\nlisten_addresses = ''\nunix_socket_directories = '%s'\nport = 5432\n" "$demo_dir" >> "$demo_dir/data/postgresql.conf"
pg_tool pg_ctl -w -D "$demo_dir/data" -l "$demo_dir/postgres.log" start >/dev/null
started=true
migrations=${DEMO_MIGRATIONS_DIR:-packages/core-server}
pg_tool createdb summary_demo
pg_tool psql -X -v ON_ERROR_STOP=1 -1 -f packages/core-server/contracts/001_monthly_contracts.sql >/dev/null
pg_tool psql -X -v ON_ERROR_STOP=1 -1 -f packages/core-server/projects/001_project_history.sql >/dev/null
pg_tool psql -X -v ON_ERROR_STOP=1 -1 -f packages/core-server/sync/001_device_events.sql >/dev/null
pg_tool psql -X -v ON_ERROR_STOP=1 -1 -f packages/core-server/extensions/001_client_extensions.sql >/dev/null
pg_tool psql -X -v ON_ERROR_STOP=1 -1 -f packages/core-server/extensions/002_running_jobs.sql >/dev/null
pg_tool psql -X -v ON_ERROR_STOP=1 -1 -f packages/core-server/mcp/001_permissions.sql >/dev/null
pg_tool psql -X -v ON_ERROR_STOP=1 -1 -f packages/core-server/mail/001_owner_mail.sql >/dev/null
pg_tool psql -X -v ON_ERROR_STOP=1 -1 -f "$migrations/contracts/001_monthly_contracts.sql" >/dev/null
pg_tool psql -X -v ON_ERROR_STOP=1 -1 -f "$migrations/projects/001_project_history.sql" >/dev/null
pg_tool psql -X -v ON_ERROR_STOP=1 -1 -f "$migrations/sync/001_device_events.sql" >/dev/null
pg_tool psql -X -v ON_ERROR_STOP=1 -1 -f "$migrations/sync/002_candidate_scope.sql" >/dev/null
pg_tool psql -X -v ON_ERROR_STOP=1 -1 -f "$migrations/extensions/001_client_extensions.sql" >/dev/null
pg_tool psql -X -v ON_ERROR_STOP=1 -1 -f "$migrations/extensions/002_running_jobs.sql" >/dev/null
pg_tool psql -X -v ON_ERROR_STOP=1 -1 -f "$migrations/mail/001_owner_mail.sql" >/dev/null
if [ "$#" -eq 0 ]; then
  node apps/server/dist/main.js --demo "$demo_dir"
else
  "$@"
fi
