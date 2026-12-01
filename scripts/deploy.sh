#!/usr/bin/env bash
# Deploy the Worker only when the remote D1 database has no pending migrations.
# A deploy ships code that may need a new column; `wrangler deploy` does not apply migrations, so a hand deploy
# once left 0012/0013 unapplied and every route touching `jobs.mode` returned 500.
# Pending migrations: apply them first (`npx wrangler d1 migrations apply ops-hub --remote`), then rerun.
set -euo pipefail
cd "$(dirname "$0")/.."

out=$(npx wrangler d1 migrations list ops-hub --remote 2>&1) || { echo "$out" >&2; echo "deploy: cannot list remote migrations; not deploying" >&2; exit 1; }
if ! grep -q 'No migrations to apply' <<<"$out"; then
  echo "$out" >&2
  echo "deploy: remote D1 has pending migrations. Back up, apply them (npx wrangler d1 migrations apply ops-hub --remote), then deploy again." >&2
  exit 1
fi
exec npx wrangler deploy "$@"
