#!/bin/bash
# Runs on the main computer: gives the backup computer the sign-ins it lacks.
# A new account is moved into place whole; a changed sign-in is replaced only
# while the backup stands by, and its worker is restarted to read it. Nothing
# is deleted there, and no sign-in is ever printed.
#
# Private settings live next to the accounts in backup-host.env (0600):
#   BACKUP_TARGET=user@host  BACKUP_KEY=/path/to/ssh/key
#   BACKUP_DIR=folder on the backup, relative to its home
#   BACKUP_SERVICE=launchd label of its worker
set -euo pipefail
umask 077
export PATH=/usr/bin:/bin:/usr/sbin:/sbin
ROOT=$(cd "$(dirname "$0")" && pwd)
. "$ROOT/backup-host.env"
remote() {
  /usr/bin/ssh -T -o BatchMode=yes -o IdentitiesOnly=yes -o StrictHostKeyChecking=yes -o UpdateHostKeys=no \
    -o ClearAllForwardings=yes -o ConnectTimeout=8 -o ServerAliveInterval=5 -o ServerAliveCountMax=3 -i "$BACKUP_KEY" "$BACKUP_TARGET" "$@"
}
fingerprint() { cat "$1/session.enc" "$1/session.key" | shasum -a 256 | cut -d' ' -f1; }
say() { echo "$(date -u +%Y-%m-%dT%H:%M:%SZ) $*"; }

there=$(remote "cd \"\$HOME/$BACKUP_DIR/accounts\" && for a in \$(ls | grep '^tiktok-[0-9][0-9]\$'); do [ -f \$a/session.enc ] && echo \"\$a \$(cat \$a/session.enc \$a/session.key | shasum -a 256 | cut -d' ' -f1)\"; done; echo end") \
  || { say "backup not reachable"; exit 0; }
[ "$(tail -1 <<<"$there")" = end ] || { say "backup answered incompletely"; exit 1; }

changed=0 new=0
for dir in "$ROOT"/accounts/tiktok-[0-9][0-9]; do
  account=$(basename "$dir")
  [ -f "$dir/session.enc" ] && [ -f "$dir/session.key" ] || continue
  # Not switched on yet: the enrollment on this computer finishes it first.
  if [ -f "$dir/enrollment.json" ] && [ ! -f "$dir/activated.json" ]; then continue; fi
  mine=$(fingerprint "$dir"); theirs=$(awk -v a="$account" '$1 == a { print $2 }' <<<"$there")
  [ "$mine" != "$theirs" ] || continue
  files="session.enc session.key"; [ -n "$theirs" ] || [ ! -f "$dir/known-rooms.json" ] || files="$files known-rooms.json"
  # shellcheck disable=SC2086
  result=$(tar -C "$dir" -cf - $files | remote "set -e; umask 077; cd \"\$HOME/$BACKUP_DIR\"
    rm -rf incoming/$account; mkdir -p incoming/$account; tar -C incoming/$account -xf -; chmod 700 incoming incoming/$account; chmod 600 incoming/$account/*
    [ \"\$(cat incoming/$account/session.enc incoming/$account/session.key | shasum -a 256 | cut -d' ' -f1)\" = $mine ] || { echo damaged; exit 0; }
    if [ ! -d accounts/$account ]; then mv incoming/$account accounts/$account; echo new; exit 0; fi
    if find accounts -maxdepth 2 -name status.json -exec grep -L '\"phase\": \"standby\"' {} + | grep -q .; then rm -rf incoming/$account; echo busy; exit 0; fi
    mv incoming/$account/session.key accounts/$account/session.key; mv incoming/$account/session.enc accounts/$account/session.enc; rm -rf incoming/$account; echo changed") \
    || { say "$account: copy failed"; exit 1; }
  say "$account: $result"
  case $result in new) new=$((new + 1));; changed) changed=$((changed + 1));; damaged) exit 1;; esac
done
if [ "$changed" -gt 0 ]; then
  remote "launchctl kickstart -k gui/\$(id -u)/$BACKUP_SERVICE" && say "backup worker restarted" || say "restart failed: restart the backup worker by hand"
fi
[ "$changed$new" != 00 ] || [ "${1:-}" != -v ] || say "nothing to copy"
