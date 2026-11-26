#!/usr/bin/env bash
# Nightly local backup of the hub's D1 database: wrangler export, gzip, keep the newest 14.
# Runs as the owner's user (systemd --user timer, deploy/systemd/). Needs `npx wrangler login` done once.
# On failure: exits non-zero, logs "backup failed" to stderr (journald) and writes $BACKUP_DIR/FAILED
# for the Watchdog to read. A later success removes FAILED.
set -uo pipefail
umask 077

DIR="${BACKUP_DIR:-$HOME/backups/ops-hub}"
KEEP=14
DATE="$(date -u +%Y-%m-%d)"
OUT="$DIR/ops-hub-$DATE.sql"
ERR="$(mktemp)"
trap 'rm -f "$ERR"' EXIT

fail() {
  local msg="backup failed: $1"
  echo "$msg" >&2
  mkdir -p "$DIR"
  { date -u +%Y-%m-%dT%H:%M:%SZ; echo "$msg"; head -c 2000 "$ERR"; } > "$DIR/FAILED"
  rm -f "$OUT" "$OUT.gz.tmp"
  exit 1
}

mkdir -p "$DIR" || fail "cannot create $DIR"
cd "$(dirname "$0")/.." || fail "cannot enter project dir"

npx --no-install wrangler d1 export ops-hub --remote --output "$OUT" 2>"$ERR" || fail "wrangler d1 export exited $?: $(tail -n 3 "$ERR" | tr '\n' ' ')"
[ -s "$OUT" ] || fail "export wrote an empty file"
gzip -c "$OUT" > "$OUT.gz.tmp" || fail "gzip failed"
mv -f "$OUT.gz.tmp" "$OUT.gz" && rm -f "$OUT"

# Prune: names sort by date, so drop all but the newest $KEEP.
ls -1 "$DIR"/ops-hub-*.sql.gz | sort | head -n -"$KEEP" | while read -r f; do rm -f -- "$f"; done

rm -f "$DIR/FAILED"
echo "backup ok: $OUT.gz"
