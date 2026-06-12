#!/usr/bin/env bash
set -euo pipefail
HERE="$(cd "$(dirname "$0")" && pwd)"
# shellcheck source=../lib.sh
. "$HERE/../lib.sh"

fail=0
check() {
  local name="$1" got="$2" want="$3"
  if [ "$got" = "$want" ]; then
    echo "ok   - $name"
  else
    echo "FAIL - $name"; echo "  got:  $got"; echo "  want: $want"; fail=1
  fi
}

# SMB mode: separate mounts under a base.
check "path map (smb)" \
  "$(derive_path_map /data /opt/immich-worker/mnt/ro /opt/immich-worker/mnt/thumbs /opt/immich-worker/mnt/encoded)" \
  "/data/thumbs:/opt/immich-worker/mnt/thumbs,/data/encoded-video:/opt/immich-worker/mnt/encoded,/data:/opt/immich-worker/mnt/ro"

# Trailing slashes are normalized away.
check "path map (trailing slashes)" \
  "$(derive_path_map /data/ /mnt/ro/ /mnt/thumbs/ /mnt/encoded/)" \
  "/data/thumbs:/mnt/thumbs,/data/encoded-video:/mnt/encoded,/data:/mnt/ro"

# Older install root.
check "path map (legacy root)" \
  "$(derive_path_map /usr/src/app/upload /m/ro /m/thumbs /m/encoded)" \
  "/usr/src/app/upload/thumbs:/m/thumbs,/usr/src/app/upload/encoded-video:/m/encoded,/usr/src/app/upload:/m/ro"

# require_var passes on a value, fails on empty.
if ( require_var MEDIA_LOCATION /data ) >/dev/null 2>&1; then echo "ok   - require_var pass"; else echo "FAIL - require_var pass"; fail=1; fi
if ( require_var SMB_HOST "" ) >/dev/null 2>&1; then echo "FAIL - require_var empty"; fail=1; else echo "ok   - require_var empty"; fi

exit "$fail"
