#!/bin/sh
set -eu
umask 077
RUNTIME=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
[ ! -e "$RUNTIME/disabled" ] || exit 0
export PATH="$RUNTIME/.venv/bin:/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin"
export SSL_CERT_FILE=$("$RUNTIME/.venv/bin/python" -m certifi)
export TIKTOK_SUPERVISED=1
# Fleet/account flock guards remain authoritative if another copy is invoked.
exec /usr/bin/caffeinate -s "$RUNTIME/.venv/bin/python" -u "$RUNTIME/api_worker.py" --fleet "$RUNTIME/accounts"
