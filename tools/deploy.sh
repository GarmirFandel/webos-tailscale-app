#!/usr/bin/env bash
# Builds the IPK and installs it on a rooted TV over SSH, then elevates
# the service to root (a reinstall resets the elevation).
#
# Usage: TV_HOST=root@192.168.x.y npm run deploy
#    or: bash tools/deploy.sh root@192.168.x.y
set -euo pipefail

TV="${1:-${TV_HOST:-}}"
if [ -z "$TV" ]; then
  echo "Usage: TV_HOST=root@<tv-ip> npm run deploy   (or: bash tools/deploy.sh root@<tv-ip>)" >&2
  exit 1
fi

APP_ID=com.github.garmirfandel.tailscale
SERVICE_ID=$APP_ID.service
HB=/media/developer/apps/usr/palm/services/org.webosbrew.hbchannel.service

cd "$(dirname "$0")/.."
rm -rf dist
npx ares-package app service -o dist >/dev/null
IPK=$(ls dist/*.ipk)
echo "Built $IPK"

scp -q -o BatchMode=yes "$IPK" "$TV:/tmp/$APP_ID.ipk"

# luna-send prints nothing without a terminal, hence -tt.
ssh -tt -o BatchMode=yes "$TV" "
  luna-send -w 60000 -i luna://com.webos.appInstallService/dev/install \
    '{\"id\":\"$APP_ID\",\"ipkUrl\":\"/tmp/$APP_ID.ipk\",\"subscribe\":true}' \
    | grep -m1 -E '\"state\":\"installed\"|errorText' | grep -o -E '\"state\":\"installed\"|\"errorText\":\"[^\"]*\"'
  rm -f /tmp/$APP_ID.ipk
  $HB/elevate-service $SERVICE_ID >/dev/null
  luna-send -n 1 luna://$SERVICE_ID/restart '{}' >/dev/null
  echo 'Service elevated'
" 2>&1 | grep -v -i -E 'post-quantum|store now|upgraded|Connection to .* closed'
