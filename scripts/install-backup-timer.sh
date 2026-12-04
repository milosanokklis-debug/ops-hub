#!/usr/bin/env bash
# Install and enable the nightly local backup (docs/owner-steps.md §8) for this user: writes ops-hub-backup.service
# (with this checkout's path and the PATH that finds npx) and ops-hub-backup.timer to ~/.config/systemd/user, makes
# ~/backups/ops-hub and enables the timer. A re-run that would change nothing changes nothing.
#   scripts/install-backup-timer.sh [--dry-run]
set -euo pipefail

dry=0
case "${1:-}" in
  "") ;;
  --dry-run) dry=1 ;;
  *) echo "usage: $0 [--dry-run]" >&2; exit 2 ;;
esac
npx=$(command -v npx) || { echo "install-backup-timer: npx is not on the PATH (install node and npm first)" >&2; exit 1; }
hub=$(cd "${BASH_SOURCE[0]%/*}/.." && pwd)
case "$hub" in *[[:space:]]*) echo "install-backup-timer: the repo path has a space: $hub" >&2; exit 1 ;; esac
units=${XDG_CONFIG_HOME:-$HOME/.config}/systemd/user
path="$(dirname "$npx"):/usr/bin:/bin"

changed=0
put() {  # put <name> <text>: write the unit when it differs
  local f=$units/$1
  if [ -f "$f" ] && [ "$(cat "$f")" = "$2" ]; then return; fi
  changed=1
  if [ "$dry" = 1 ]; then echo "would write $f"; return; fi
  mkdir -p "$units"
  printf '%s\n' "$2" > "$f"
  echo "wrote $f"
}
put ops-hub-backup.service "$(sed -e "s|@HUB_DIR@|$hub|g" -e "s|@PATH@|$path|g" "$hub/deploy/systemd/ops-hub-backup.service")"
put ops-hub-backup.timer "$(cat "$hub/deploy/systemd/ops-hub-backup.timer")"

if [ ! -d "$HOME/backups/ops-hub" ]; then
  if [ "$dry" = 1 ]; then echo "would make $HOME/backups/ops-hub"; else mkdir -p "$HOME/backups/ops-hub"; fi
fi
enabled=0
systemctl --user is-enabled ops-hub-backup.timer >/dev/null 2>&1 && enabled=1
if [ "$changed" = 1 ] || [ "$enabled" = 0 ]; then
  if [ "$dry" = 1 ]; then echo "would run: systemctl --user daemon-reload; systemctl --user enable --now ops-hub-backup.timer"; exit 0; fi
  systemctl --user daemon-reload
  systemctl --user enable --now ops-hub-backup.timer
  echo "enabled ops-hub-backup.timer (next run: systemctl --user list-timers ops-hub-backup.timer)"
else
  echo "ok: ops-hub-backup.timer installed and enabled"
fi
