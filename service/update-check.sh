#!/bin/sh
# Tailscale Manager: hourly trigger for the daily update check.
# Linked from /var/lib/webosbrew/init.d/tailscale-manager by the app.
SERVICE_ID=com.github.garmirfandel.tailscale.service
SERVICE_DIR=/media/developer/apps/usr/palm/services/$SERVICE_ID
PIDFILE=/tmp/tailscale-manager-checker.pid
if [ ! -d "$SERVICE_DIR" ]; then exit 0; fi
if [ -f "$PIDFILE" ] && kill -0 "$(cat "$PIDFILE")" 2>/dev/null; then exit 0; fi
(
  sleep 120
  while [ -d "$SERVICE_DIR" ]; do
    luna-send -n 1 -w 120000 luna://$SERVICE_ID/backgroundCheck '{}'
    sleep 3600
  done
) </dev/null >/dev/null 2>&1 &
echo $! > "$PIDFILE"
