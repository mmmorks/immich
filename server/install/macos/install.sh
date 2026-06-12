#!/usr/bin/env bash
# Install the native macOS immich media-worker: prereqs -> build -> SMB mounts -> two
# LaunchAgents (mounter + worker), both run as the logged-in worker user. Run with sudo.
#   sudo ./install.sh                         # reads ./media-worker.conf if present
#   sudo MEDIA_LOCATION=/data SMB_HOST=... ./install.sh
#   sudo ./install.sh --ro-path /m/ro --thumbs-path /m/th --encoded-path /m/en   # skip SMB
set -euo pipefail
HERE="$(cd "$(dirname "$0")" && pwd)"
. "$HERE/lib.sh"

# --- config: file (optional) then environment override; CLI flags last ---
[ -f "$HERE/media-worker.conf" ] && . "$HERE/media-worker.conf"
RO_PATH="" ; THUMBS_PATH="" ; ENCODED_PATH=""
while [ "$#" -gt 0 ]; do
  case "$1" in
    --ro-path) RO_PATH="$2"; shift 2 ;;
    --thumbs-path) THUMBS_PATH="$2"; shift 2 ;;
    --encoded-path) ENCODED_PATH="$2"; shift 2 ;;
    *) echo "unknown arg: $1" >&2; exit 2 ;;
  esac
done

MEDIA_LOCATION="${MEDIA_LOCATION:-/data}"
WORKER_PORT="${WORKER_PORT:-3004}"
MOUNT_BASE="${MOUNT_BASE:-/opt/immich-worker/mnt}"
INSTALL_DIR="/opt/immich-worker"
LOG_DIR="/opt/immich-worker"
PASS_FILE="$INSTALL_DIR/smb-pass"
REPO_SERVER_DIR="$(cd "$HERE/../.." && pwd)"   # .../server
WORKER_PLIST="/Library/LaunchAgents/app.immich.media-worker.plist"
MOUNTS_PLIST="/Library/LaunchAgents/app.immich.media-mounts.plist"

# SMB mode unless all three explicit paths were given.
USE_SMB=1
if [ -n "$RO_PATH" ] && [ -n "$THUMBS_PATH" ] && [ -n "$ENCODED_PATH" ]; then
  USE_SMB=0
fi

# --- 0) preflight ---
[ "$(id -u)" -eq 0 ] || { echo "run with sudo" >&2; exit 1; }
[ "$(uname -s)" = "Darwin" ] || { echo "macOS only" >&2; exit 1; }
[ "$(uname -m)" = "arm64" ] || { echo "Apple Silicon (arm64) only" >&2; exit 1; }
WORKER_USER="${SUDO_USER:-}"
[ -n "$WORKER_USER" ] && [ "$WORKER_USER" != "root" ] || {
  echo "run via 'sudo' as the worker user (need SUDO_USER; agents run in that user's GUI session)" >&2; exit 1; }
WORKER_UID="$(id -u "$WORKER_USER")"
command -v brew >/dev/null || {
  echo "Homebrew required. Install from https://brew.sh then re-run." >&2; exit 1; }

require_var MEDIA_LOCATION "$MEDIA_LOCATION"
if [ "$USE_SMB" -eq 1 ]; then
  require_var SMB_HOST "${SMB_HOST:-}"
  require_var SMB_USER "${SMB_USER:-}"
  require_var SMB_PASSWORD "${SMB_PASSWORD:-}"
  require_var SMB_SHARE_RO "${SMB_SHARE_RO:-}"
  require_var SMB_SHARE_THUMBS "${SMB_SHARE_THUMBS:-}"
  require_var SMB_SHARE_ENCODED "${SMB_SHARE_ENCODED:-}"
fi

# --- 1) ffmpeg with VideoToolbox ---
sudo -u "$WORKER_USER" brew list ffmpeg >/dev/null 2>&1 || sudo -u "$WORKER_USER" brew install ffmpeg
if ! /opt/homebrew/bin/ffmpeg -hide_banner -encoders 2>/dev/null | grep -Eq 'h264_videotoolbox|hevc_videotoolbox'; then
  echo "error: installed ffmpeg lacks VideoToolbox encoders (h264_videotoolbox/hevc_videotoolbox)" >&2
  exit 1
fi
echo "ffmpeg VideoToolbox encoders present"

# --- 2) toolchain (mise -> pinned node + pnpm) & 3) build ---
sudo -u "$WORKER_USER" brew list mise >/dev/null 2>&1 || sudo -u "$WORKER_USER" brew install mise
( cd "$REPO_SERVER_DIR/.." && sudo -u "$WORKER_USER" /opt/homebrew/bin/mise install )
# SHARP EDGE: build runs from the server dir, but `pnpm install --filter immich` and
# `pnpm run build` rely on the pnpm workspace defined at the REPO ROOT. If the build does not
# emit dist/main.js, re-run so pnpm resolves the workspace (i.e. ensure the full repo root is
# present / the workspace lockfile is intact); the explicit dist/main.js check below catches it.
( cd "$REPO_SERVER_DIR" \
  && sudo -u "$WORKER_USER" /opt/homebrew/bin/mise exec -- pnpm install --filter immich --frozen-lockfile \
  && sudo -u "$WORKER_USER" /opt/homebrew/bin/mise exec -- pnpm run build )
[ -f "$REPO_SERVER_DIR/dist/main.js" ] || { echo "build did not produce dist/main.js" >&2; exit 1; }
echo "server built: $REPO_SERVER_DIR/dist/main.js"

# --- 4) resolve the three target mount dirs + derive the path map ---
if [ "$USE_SMB" -eq 1 ]; then
  RO_DIR="$MOUNT_BASE/ro"; THUMBS_DIR="$MOUNT_BASE/thumbs"; ENCODED_DIR="$MOUNT_BASE/encoded"
else
  RO_DIR="$RO_PATH"; THUMBS_DIR="$THUMBS_PATH"; ENCODED_DIR="$ENCODED_PATH"
fi
PATH_MAP="$(derive_path_map "$MEDIA_LOCATION" "$RO_DIR" "$THUMBS_DIR" "$ENCODED_DIR")"
echo "path map: $PATH_MAP"

# --- 5) lay down install dir; tear down prior agents BEFORE chown (never chown into a live mount) ---
mkdir -p "$INSTALL_DIR" "$RO_DIR" "$THUMBS_DIR" "$ENCODED_DIR"
launchctl asuser "$WORKER_UID" launchctl bootout "gui/$WORKER_UID" "$WORKER_PLIST" 2>/dev/null || true
launchctl asuser "$WORKER_UID" launchctl bootout "gui/$WORKER_UID" "$MOUNTS_PLIST" 2>/dev/null || true
if [ "$USE_SMB" -eq 1 ]; then
  for d in ro thumbs encoded; do
    /sbin/umount -f "$MOUNT_BASE/$d" 2>/dev/null \
      || /usr/sbin/diskutil unmount force "$MOUNT_BASE/$d" >/dev/null 2>&1 || true
  done
fi
# mount-shares.sh is the SMB-mode marker: start-media-worker.sh runs it only when present, so in
# --*-path (escape-hatch) mode we must NOT install it (else the worker runs it every startup, it
# trips the SMB_HOST guard, and the wrapper logs a spurious warning forever). Remove any stale
# copy so re-running SMB->escape-hatch cleans up.
if [ "$USE_SMB" -eq 1 ]; then
  cp "$HERE/mount-shares.sh" "$INSTALL_DIR/mount-shares.sh"; chmod 755 "$INSTALL_DIR/mount-shares.sh"
else
  rm -f "$INSTALL_DIR/mount-shares.sh"
fi
# start-media-worker.sh: substitute @INSTALL_DIR@ / @REPO_SERVER_DIR@ tokens.
sed -e "s#@INSTALL_DIR@#$INSTALL_DIR#g" -e "s#@REPO_SERVER_DIR@#$REPO_SERVER_DIR#g" \
  "$HERE/start-media-worker.sh" > "$INSTALL_DIR/start-media-worker.sh"
chmod 755 "$INSTALL_DIR/start-media-worker.sh"

if [ "$USE_SMB" -eq 1 ]; then
  # nsmb.conf: drop signing requirement (largest macOS SMB throughput win); normalize in place.
  if grep -qs '^signing_required=' /etc/nsmb.conf; then
    grep -qs '^signing_required=no' /etc/nsmb.conf || sed -i '' 's/^signing_required=.*/signing_required=no/' /etc/nsmb.conf
  else
    [ -f /etc/nsmb.conf ] && grep -qs '^\[default\]' /etc/nsmb.conf || printf '[default]\n' >> /etc/nsmb.conf
    printf 'signing_required=no\n' >> /etc/nsmb.conf
  fi
  # Create restrictively from the start (no brief 0644 window holding the SMB password).
  ( umask 077; printf '%s' "$SMB_PASSWORD" > "$PASS_FILE" )
  sudo -u "$WORKER_USER" defaults write com.apple.desktopservices DSDontWriteNetworkStores -bool true || true
fi

chown -R "$WORKER_USER":staff "$INSTALL_DIR"
[ "$USE_SMB" -eq 1 ] && chmod 600 "$PASS_FILE"

# --- 6) + 7) render plists with PlistBuddy, owned root:wheel, then bootstrap into the user GUI ---
install_plist() {
  local src="$1" dst="$2"; shift 2
  cp "$src" "$dst"; chmod 644 "$dst"; chown root:wheel "$dst"
  while [ "$#" -gt 0 ]; do
    # $1 = token like @PATH_MAP@ ; $2 = value
    local tok="${1#@}"; tok="${tok%@}"; local val="$2"; shift 2
    # SHARP EDGE: '#' is the sed delimiter, so substituted values are safe with '/ : ,' (paths +
    # PATH_MAP separators). We escape both a literal '#' (the delimiter) and '&' (sed's whole-match
    # replacement metachar) in the value. A value containing a newline would still break this and
    # would need a different approach (e.g. PlistBuddy Set) -- none of our tokens (paths, ports,
    # share names, path map) can contain that, so this is safe here.
    val="${val//&/\\&}"; val="${val//#/\\#}"
    /usr/bin/sed -i '' "s#@${tok}@#${val}#g" "$dst"
  done
}

WORKER_TOKENS=( @INSTALL_DIR@ "$INSTALL_DIR" @WORKER_PORT@ "$WORKER_PORT" @PATH_MAP@ "$PATH_MAP" @LOG_DIR@ "$LOG_DIR" )
install_plist "$HERE/app.immich.media-worker.plist" "$WORKER_PLIST" "${WORKER_TOKENS[@]}"
if [ -n "${OFFLOAD_KEY:-}" ]; then
  /usr/libexec/PlistBuddy -c "Add :EnvironmentVariables:IMMICH_MEDIA_WORKER_KEY string $OFFLOAD_KEY" "$WORKER_PLIST"
fi

if [ "$USE_SMB" -eq 1 ]; then
  MOUNT_TOKENS=( @INSTALL_DIR@ "$INSTALL_DIR" @SMB_HOST@ "$SMB_HOST" @SMB_USER@ "$SMB_USER" \
    @SMB_SHARE_RO@ "$SMB_SHARE_RO" @SMB_SHARE_THUMBS@ "$SMB_SHARE_THUMBS" @SMB_SHARE_ENCODED@ "$SMB_SHARE_ENCODED" \
    @MOUNT_BASE@ "$MOUNT_BASE" @PASS_FILE@ "$PASS_FILE" @LOG_DIR@ "$LOG_DIR" )
  install_plist "$HERE/app.immich.media-mounts.plist" "$MOUNTS_PLIST" "${MOUNT_TOKENS[@]}"
  launchctl asuser "$WORKER_UID" launchctl bootstrap "gui/$WORKER_UID" "$MOUNTS_PLIST"
  launchctl asuser "$WORKER_UID" launchctl kickstart -k "gui/$WORKER_UID/app.immich.media-mounts"
fi

launchctl asuser "$WORKER_UID" launchctl bootstrap "gui/$WORKER_UID" "$WORKER_PLIST"
launchctl asuser "$WORKER_UID" launchctl kickstart -k "gui/$WORKER_UID/app.immich.media-worker"

echo "installed. worker on port $WORKER_PORT as $WORKER_USER (uid $WORKER_UID)."
echo "logs: $LOG_DIR/media-worker.log  $LOG_DIR/media-mounts.log"
