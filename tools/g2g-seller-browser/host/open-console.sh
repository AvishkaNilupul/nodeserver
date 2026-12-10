#!/bin/sh
# Opens a private Unix-socket SSH forward and the matching native viewer.
# Supply the same SSH target/options used to administer nodeserver.
set -eu
umask 077
if [ "$#" -lt 1 ]; then
  echo 'usage: open-console.sh [ssh-options] user@host' >&2
  exit 2
fi
: "${TMPDIR:=/tmp}"
runtime=$(mktemp -d "${TMPDIR%/}/g2g-console.XXXXXXXX")
control=$runtime/control
desktop=$runtime/desktop
viewer=${G2G_VNC_VIEWER:-}
if [ -z "$viewer" ]; then
  for candidate in "$HOME/Applications/TigerVNC.app/Contents/MacOS/vncviewer" /Applications/TigerVNC.app/Contents/MacOS/vncviewer; do
    if [ -x "$candidate" ]; then viewer=$candidate; break; fi
  done
fi
if [ -z "$viewer" ]; then viewer=$(command -v vncviewer || :); fi
if [ ! -x "$viewer" ]; then echo 'Install TigerVNC Viewer to open the seller desktop.' >&2; rmdir "$runtime"; exit 2; fi
cleanup() {
  ssh -S "$control" -O exit "$@" >/dev/null 2>&1 || :
  rm -f "$control" "$desktop"
  rmdir "$runtime" 2>/dev/null || :
}
trap 'cleanup "$@"' EXIT
trap 'exit 1' HUP INT TERM
ssh -MNf -S "$control" -o ExitOnForwardFailure=yes -o StreamLocalBindMask=0177 \
  -o ServerAliveInterval=30 -o ServerAliveCountMax=3 \
  -L "$desktop:/run/g2g-seller-display/desktop.sock" "$@"
"$viewer" -Shared -SendClipboard=0 -AcceptClipboard=0 "$desktop"
