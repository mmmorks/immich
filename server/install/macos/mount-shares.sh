#!/usr/bin/env bash
# Idempotently mount the three immich media-worker SMB shares. Run by a per-user LaunchAgent
# AS THE WORKER USER (macOS only lets the user who created a network mount access it). Runs at
# login and every 120s (self-healing): a live mount is left alone; a stale one is force-
# unmounted and remounted. Also callable once at worker startup. All inputs come from the
# environment so the script carries no site specifics.
#   SMB_HOST SMB_USER SMB_SHARE_RO SMB_SHARE_THUMBS SMB_SHARE_ENCODED MOUNT_BASE PASS_FILE
set -euo pipefail

: "${SMB_HOST:?SMB_HOST required}"
: "${SMB_USER:?SMB_USER required}"
: "${SMB_SHARE_RO:?SMB_SHARE_RO required}"
: "${SMB_SHARE_THUMBS:?SMB_SHARE_THUMBS required}"
: "${SMB_SHARE_ENCODED:?SMB_SHARE_ENCODED required}"
MOUNT_BASE="${MOUNT_BASE:-/opt/immich-worker/mnt}"
PASS_FILE="${PASS_FILE:-/opt/immich-worker/smb-pass}"

PASS="$(/bin/cat "$PASS_FILE")"

unmount_mp() {
  /sbin/umount -f "$1" 2>/dev/null \
    || /usr/sbin/diskutil unmount force "$1" >/dev/null 2>&1 \
    || true
}

# mount_one KEY SHARE EXTRA_OPTS
mount_one() {
  local key="$1" share="$2" extra="$3" mp="$MOUNT_BASE/$key"
  /bin/mkdir -p "$mp"
  if /sbin/mount | /usr/bin/grep -q " on $mp (smbfs"; then
    if /bin/ls "$mp" >/dev/null 2>&1; then
      return 0                       # live mount -> nothing to do
    fi
    echo "stale mount at $mp; remounting"
    unmount_mp "$mp"
  fi
  echo "mounting //${SMB_USER}@${SMB_HOST}/${share} -> $mp"
  local err
  if ! err="$(/sbin/mount_smbfs -o "soft${extra}" \
      "//${SMB_USER}:${PASS}@${SMB_HOST}/${share}" "$mp" 2>&1)"; then
    echo "mount failed for $share: ${err//$PASS/***}"
    return 1
  fi
}

mount_one ro      "$SMB_SHARE_RO"      ,rdonly
mount_one thumbs  "$SMB_SHARE_THUMBS"  ""
mount_one encoded "$SMB_SHARE_ENCODED" ""
echo "immich media-worker SMB mounts OK"
