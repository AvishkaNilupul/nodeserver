#!/bin/sh
set -eu
umask 077
export XAUTHORITY=/run/g2g-seller-display/Xauthority
# Never put the private display cookie on a command line or in the journal.
touch "$XAUTHORITY"
{
  printf 'add :91 . '
  od -An -N16 -tx1 /dev/urandom | tr -d ' \n'
  printf '\n'
} | xauth -q -f "$XAUTHORITY"

# SSH authenticates the operator before opening this owner-only Unix socket.
# There is no VNC TCP listener or shared desktop.
exec /usr/bin/Xtigervnc :91 -auth "$XAUTHORITY" -nolisten tcp -noreset \
  -geometry 1280x800 -depth 24 -desktop 'G2G seller browser' \
  -rfbport -1 -rfbunixpath /run/g2g-seller-display/desktop.sock -rfbunixmode 0600 \
  -SecurityTypes None -UseIPv4=0 -UseIPv6=0 -AcceptCutText=0 -SendCutText=0
