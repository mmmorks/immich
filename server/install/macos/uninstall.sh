#!/usr/bin/env bash
# Remove the native macOS immich media-worker: boot out both agents, unmount, delete files.
# Touches nothing on the NAS. Run with sudo (as the worker user, so SUDO_USER resolves).
#   sudo ./uninstall.sh
set -euo pipefail
[ "$(id -u)" -eq 0 ] || { echo "run with sudo" >&2; exit 1; }
WORKER_USER="${SUDO_USER:-}"
[ -n "$WORKER_USER" ] && [ "$WORKER_USER" != "root" ] || { echo "run via 'sudo' as the worker user" >&2; exit 1; }
WORKER_UID="$(id -u "$WORKER_USER")"
INSTALL_DIR="/opt/immich-worker"
MOUNT_BASE="$INSTALL_DIR/mnt"
WORKER_PLIST="/Library/LaunchAgents/app.immich.media-worker.plist"
MOUNTS_PLIST="/Library/LaunchAgents/app.immich.media-mounts.plist"

for p in "$WORKER_PLIST" "$MOUNTS_PLIST"; do
  launchctl asuser "$WORKER_UID" launchctl bootout "gui/$WORKER_UID" "$p" 2>/dev/null || true
  rm -f "$p"
done
for d in ro thumbs encoded; do
  /sbin/umount -f "$MOUNT_BASE/$d" 2>/dev/null \
    || /usr/sbin/diskutil unmount force "$MOUNT_BASE/$d" >/dev/null 2>&1 || true
done
rm -rf "$INSTALL_DIR"
echo "uninstalled. NAS shares untouched."
