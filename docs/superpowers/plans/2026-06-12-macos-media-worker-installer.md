# macOS Media-Worker Installer Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** A self-contained, generic installer under `server/install/macos/` that builds and runs the immich media-worker natively on an Apple Silicon Mac for VideoToolbox transcoding, including mounting its SMB shares and installing two LaunchAgents.

**Architecture:** Pure-logic helpers (`lib.sh`) are unit-tested on any machine; side-effectful pieces (`mount-shares.sh`, two `.plist` templates, `start-media-worker.sh`, `install.sh`, `uninstall.sh`) are syntax-gated with `bash -n` / `plutil -lint` and verified operationally on real hardware. The mounter and worker run as **two separate LaunchAgents** in the logged-in user's GUI domain; the worker's wrapper calls the idempotent mount script once at startup for ordering.

**Tech Stack:** bash (must run on macOS system bash 3.2 — no bash-4 features), `launchd`/`launchctl`, `mount_smbfs`, Homebrew, `mise` (pinned Node 24.14.1 + pnpm), `nest build`, `PlistBuddy`/`plutil`.

**Spec:** `docs/superpowers/specs/2026-06-12-macos-media-worker-installer-design.md`

**Reference (source of the genericized mount pattern):** `~/Code/my-scripts/truenas/immich/smb-worker/mac/` — `install-mac.sh`, `mount-immich-shares.sh`, `me.morkel.immich-smb.plist`.

**Global constraints for every script:**
- Shebang `#!/usr/bin/env bash`; `set -euo pipefail`; **no bash-4 features** (no associative arrays, no `${x,,}`, no `mapfile`) — the target Mac's `/bin/bash` is 3.2.
- Never echo `SMB_PASSWORD`; scrub it from any captured stderr.
- Every mutation is idempotent (re-running `install.sh` is safe).

---

## File Structure

```
server/install/macos/
  README.md                       # how to run it (Task 8)
  media-worker.conf.example       # operator copies to media-worker.conf, edits (Task 1)
  lib.sh                          # pure helpers: derive_path_map, require_var, etc. (Task 2)
  mount-shares.sh                 # generic self-healing SMB mount (Task 3)
  app.immich.media-mounts.plist   # LaunchAgent template: the mounter (Task 4)
  start-media-worker.sh           # wrapper: one-shot mount + exec node (Task 5)
  app.immich.media-worker.plist   # LaunchAgent template: the worker (Task 5)
  install.sh                      # orchestrator (Task 6)
  uninstall.sh                    # teardown (Task 7)
  test/
    lib.test.sh                   # pure-bash unit tests for lib.sh (Task 2)
```

Path-map derivation is the one piece of real logic, so it is factored into `lib.sh` and unit-tested. The plist templates carry placeholder tokens (e.g. `@PATH_MAP@`) that `install.sh` replaces with `PlistBuddy`, so the committed templates stay free of environment specifics.

---

### Task 1: Scaffold directory + config example

**Files:**
- Create: `server/install/macos/media-worker.conf.example`

- [ ] **Step 1: Create the directory and config example**

Create `server/install/macos/media-worker.conf.example`:

```bash
# Copy to media-worker.conf and edit. Sourced by install.sh (plain shell assignments).
# All values can also be passed as environment variables instead.

# --- worker ---
# The SERVER's media-location root (the path space the main server uses internally).
# Modern docker installs: /data. Older installs: /usr/src/app/upload.
MEDIA_LOCATION=/data
WORKER_PORT=3004
# Optional shared secret; must match IMMICH_MEDIA_WORKER_KEY on the main server.
#OFFLOAD_KEY=

# --- SMB mounts (omit this whole block if you pass --ro-path/--thumbs-path/--encoded-path) ---
MOUNT_BASE=/opt/immich-worker/mnt
SMB_HOST=nas.example.lan
SMB_USER=immichworker
SMB_PASSWORD=changeme
SMB_SHARE_RO=immich-ro
SMB_SHARE_THUMBS=immich-thumbs
SMB_SHARE_ENCODED=immich-encoded
```

- [ ] **Step 2: Verify the file exists**

Run: `test -f server/install/macos/media-worker.conf.example && echo OK`
Expected: `OK`

- [ ] **Step 3: Commit**

```bash
git add server/install/macos/media-worker.conf.example
git commit -m "feat(install): macOS media-worker config example"
```

---

### Task 2: Pure helpers in `lib.sh` (TDD)

**Files:**
- Create: `server/install/macos/lib.sh`
- Test: `server/install/macos/test/lib.test.sh`

`derive_path_map ROOT RO_DIR THUMBS_DIR ENCODED_DIR` emits the longest-prefix-wins triple the `PathTranslator` consumes. `require_var NAME VALUE` fails with a clear message when a required value is empty.

- [ ] **Step 1: Write the failing test**

Create `server/install/macos/test/lib.test.sh`:

```bash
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
```

- [ ] **Step 2: Run the test to verify it fails**

Run: `bash server/install/macos/test/lib.test.sh`
Expected: FAIL — `lib.sh` does not exist yet (source error / `derive_path_map: command not found`).

- [ ] **Step 3: Write the minimal implementation**

Create `server/install/macos/lib.sh`:

```bash
#!/usr/bin/env bash
# Pure, side-effect-free helpers shared by the macOS media-worker installer.
# Sourced, not executed. Safe to source under `set -euo pipefail`.

# Strip a single trailing slash (no-op on "/" handled by callers using real paths).
_strip_slash() { printf '%s' "${1%/}"; }

# derive_path_map ROOT RO_DIR THUMBS_DIR ENCODED_DIR
# Emits IMMICH_MEDIA_WORKER_PATH_MAP: the two specific output mappings first, the root last.
# PathTranslator sorts by descending `from` length, so order here is cosmetic, but we emit
# longest-first for human readability.
derive_path_map() {
  local root ro thumbs encoded
  root="$(_strip_slash "$1")"
  ro="$(_strip_slash "$2")"
  thumbs="$(_strip_slash "$3")"
  encoded="$(_strip_slash "$4")"
  printf '%s/thumbs:%s,%s/encoded-video:%s,%s:%s' \
    "$root" "$thumbs" "$root" "$encoded" "$root" "$ro"
}

# require_var NAME VALUE -> exit 1 with a message if VALUE is empty.
require_var() {
  if [ -z "${2:-}" ]; then
    echo "error: required value '$1' is empty (set it in media-worker.conf or the environment)" >&2
    return 1
  fi
}
```

- [ ] **Step 4: Run the test to verify it passes**

Run: `bash server/install/macos/test/lib.test.sh; echo "exit=$?"`
Expected: all `ok` lines and `exit=0`.

- [ ] **Step 5: Syntax-check**

Run: `bash -n server/install/macos/lib.sh && echo OK`
Expected: `OK`

- [ ] **Step 6: Commit**

```bash
git add server/install/macos/lib.sh server/install/macos/test/lib.test.sh
git commit -m "feat(install): path-map + validation helpers with unit tests"
```

---

### Task 3: Generic self-healing mount script

**Files:**
- Create: `server/install/macos/mount-shares.sh`

Genericized from `smb-worker/mac/mount-immich-shares.sh`: host/user/shares/mount-base/password-file come from the environment (injected by the mounter LaunchAgent) instead of being hardcoded.

- [ ] **Step 1: Write the script**

Create `server/install/macos/mount-shares.sh`:

```bash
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
  local key="$1" share="$2" extra="$3" mp="$MOUNT_BASE/$1"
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
```

- [ ] **Step 2: Syntax-check**

Run: `bash -n server/install/macos/mount-shares.sh && echo OK`
Expected: `OK`

- [ ] **Step 3: Verify required-var guard fires without env**

Run: `bash server/install/macos/mount-shares.sh; echo "exit=$?"`
Expected: a non-zero `exit=` and a message like `SMB_HOST required` (it must refuse to run with no config, never attempt a mount).

- [ ] **Step 4: Commit**

```bash
git add server/install/macos/mount-shares.sh
git commit -m "feat(install): generic self-healing SMB mount script"
```

---

### Task 4: Mounter LaunchAgent template

**Files:**
- Create: `server/install/macos/app.immich.media-mounts.plist`

Carries `@TOKEN@` placeholders that `install.sh` fills with `PlistBuddy`. `RunAtLoad` + `StartInterval 120` is the periodic self-heal.

- [ ] **Step 1: Write the plist template**

Create `server/install/macos/app.immich.media-mounts.plist`:

```xml
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
    <key>Label</key>
    <string>app.immich.media-mounts</string>
    <key>ProgramArguments</key>
    <array>
        <string>@INSTALL_DIR@/mount-shares.sh</string>
    </array>
    <key>EnvironmentVariables</key>
    <dict>
        <key>SMB_HOST</key><string>@SMB_HOST@</string>
        <key>SMB_USER</key><string>@SMB_USER@</string>
        <key>SMB_SHARE_RO</key><string>@SMB_SHARE_RO@</string>
        <key>SMB_SHARE_THUMBS</key><string>@SMB_SHARE_THUMBS@</string>
        <key>SMB_SHARE_ENCODED</key><string>@SMB_SHARE_ENCODED@</string>
        <key>MOUNT_BASE</key><string>@MOUNT_BASE@</string>
        <key>PASS_FILE</key><string>@PASS_FILE@</string>
    </dict>
    <key>RunAtLoad</key>
    <true/>
    <key>StartInterval</key>
    <integer>120</integer>
    <key>StandardOutPath</key>
    <string>@LOG_DIR@/media-mounts.log</string>
    <key>StandardErrorPath</key>
    <string>@LOG_DIR@/media-mounts.log</string>
</dict>
</plist>
```

- [ ] **Step 2: Validate the plist parses**

Run: `plutil -lint server/install/macos/app.immich.media-mounts.plist`
Expected: `...app.immich.media-mounts.plist: OK` (placeholder strings are valid plist string values).

- [ ] **Step 3: Commit**

```bash
git add server/install/macos/app.immich.media-mounts.plist
git commit -m "feat(install): mounter LaunchAgent template"
```

---

### Task 5: Worker wrapper + worker LaunchAgent template

**Files:**
- Create: `server/install/macos/start-media-worker.sh`
- Create: `server/install/macos/app.immich.media-worker.plist`

The wrapper does the one-shot idempotent mount (ordering), then `exec`s the pinned Node via `mise` from the server dir so `mise.toml` applies. The worker env is supplied by the plist.

- [ ] **Step 1: Write the wrapper**

Create `server/install/macos/start-media-worker.sh`:

```bash
#!/usr/bin/env bash
# Worker LaunchAgent entrypoint. Ensures mounts exist (idempotent one-shot), then execs the
# pinned Node on the built server. Env (IMMICH_WORKERS_INCLUDE, IMMICH_MEDIA_WORKER_*) is set
# by the LaunchAgent. INSTALL_DIR and REPO_SERVER_DIR are substituted at install time.
set -euo pipefail
INSTALL_DIR="@INSTALL_DIR@"
REPO_SERVER_DIR="@REPO_SERVER_DIR@"

# One-shot mount for start ordering; only when the SMB layer is installed (skipped in
# --*-path mode, where mount-shares.sh is absent). A live mount is a no-op.
if [ -x "$INSTALL_DIR/mount-shares.sh" ]; then
  "$INSTALL_DIR/mount-shares.sh" || echo "warning: startup mount returned non-zero; relying on health probe + self-heal"
fi

cd "$REPO_SERVER_DIR"
# `mise exec` resolves the Node version pinned in the repo's mise.toml.
exec mise exec -- node dist/main.js
```

- [ ] **Step 2: Syntax-check the wrapper**

Run: `bash -n server/install/macos/start-media-worker.sh && echo OK`
Expected: `OK`

- [ ] **Step 3: Write the worker plist template**

Create `server/install/macos/app.immich.media-worker.plist`:

```xml
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
    <key>Label</key>
    <string>app.immich.media-worker</string>
    <key>ProgramArguments</key>
    <array>
        <string>@INSTALL_DIR@/start-media-worker.sh</string>
    </array>
    <key>EnvironmentVariables</key>
    <dict>
        <key>PATH</key><string>/opt/homebrew/bin:/usr/bin:/bin:/usr/sbin:/sbin</string>
        <key>IMMICH_WORKERS_INCLUDE</key><string>media-worker</string>
        <key>IMMICH_MEDIA_WORKER_PORT</key><string>@WORKER_PORT@</string>
        <key>IMMICH_MEDIA_WORKER_PATH_MAP</key><string>@PATH_MAP@</string>
    </dict>
    <key>KeepAlive</key>
    <true/>
    <key>RunAtLoad</key>
    <true/>
    <key>StandardOutPath</key>
    <string>@LOG_DIR@/media-worker.log</string>
    <key>StandardErrorPath</key>
    <string>@LOG_DIR@/media-worker.log</string>
</dict>
</plist>
```

Note: `IMMICH_MEDIA_WORKER_KEY` is intentionally **absent** from the template; `install.sh` adds it via `PlistBuddy` only when `OFFLOAD_KEY` is set (Task 6, Step 7). The worker spawns `ffmpeg`/`ffprobe` from `PATH`, hence `/opt/homebrew/bin` first.

- [ ] **Step 4: Validate the plist parses**

Run: `plutil -lint server/install/macos/app.immich.media-worker.plist`
Expected: `...app.immich.media-worker.plist: OK`

- [ ] **Step 5: Commit**

```bash
git add server/install/macos/start-media-worker.sh server/install/macos/app.immich.media-worker.plist
git commit -m "feat(install): worker startup wrapper + worker LaunchAgent template"
```

---

### Task 6: The installer (`install.sh`)

**Files:**
- Create: `server/install/macos/install.sh`

Orchestrates the seven spec steps. Run with `sudo` (needs root for `/etc/nsmb.conf`); resolves the worker user from `SUDO_USER` and bootstraps both agents into `gui/<uid>`.

- [ ] **Step 1: Write the installer**

Create `server/install/macos/install.sh`:

```bash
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
cp "$HERE/mount-shares.sh" "$INSTALL_DIR/mount-shares.sh"; chmod 755 "$INSTALL_DIR/mount-shares.sh"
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
  printf '%s' "$SMB_PASSWORD" > "$PASS_FILE"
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
    /usr/bin/sed -i '' "s#@${tok}@#${val//#/\\#}#g" "$dst"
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
```

- [ ] **Step 2: Syntax-check**

Run: `bash -n server/install/macos/install.sh && echo OK`
Expected: `OK`

- [ ] **Step 3: Verify non-root refusal**

Run: `server/install/macos/install.sh; echo "exit=$?"`
Expected: non-zero exit with `run with sudo` (the `id -u` guard fires before any mutation).

- [ ] **Step 4: Commit**

```bash
git add server/install/macos/install.sh
git commit -m "feat(install): macOS media-worker installer orchestrator"
```

---

### Task 7: Uninstaller

**Files:**
- Create: `server/install/macos/uninstall.sh`

- [ ] **Step 1: Write the uninstaller**

Create `server/install/macos/uninstall.sh`:

```bash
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
```

- [ ] **Step 2: Syntax-check**

Run: `bash -n server/install/macos/uninstall.sh && echo OK`
Expected: `OK`

- [ ] **Step 3: Verify non-root refusal**

Run: `server/install/macos/uninstall.sh; echo "exit=$?"`
Expected: non-zero exit with `run with sudo`.

- [ ] **Step 4: Make scripts executable and commit**

```bash
chmod +x server/install/macos/install.sh server/install/macos/uninstall.sh \
  server/install/macos/mount-shares.sh server/install/macos/start-media-worker.sh
git add server/install/macos/uninstall.sh
git update-index --chmod=+x server/install/macos/install.sh server/install/macos/uninstall.sh \
  server/install/macos/mount-shares.sh server/install/macos/start-media-worker.sh
git commit -m "feat(install): macOS media-worker uninstaller; mark scripts executable"
```

---

### Task 8: README + docs link

**Files:**
- Create: `server/install/macos/README.md`
- Modify: `docs/docs/features/hardware-transcoding.md` (the "VideoToolbox on a native macOS media worker" section)

- [ ] **Step 1: Write the module README**

Create `server/install/macos/README.md`:

```markdown
# macOS media-worker installer

Build and run the immich **media worker** natively on an Apple Silicon Mac for VideoToolbox
transcoding. Installs two per-user LaunchAgents — an SMB **mounter** (self-healing) and the
**worker** itself — plus a VideoToolbox-enabled ffmpeg and the pinned Node toolchain.

Design: `../../../docs/superpowers/specs/2026-06-12-macos-media-worker-installer-design.md`

## Prerequisites

- Apple Silicon Mac, Homebrew installed.
- SMB shares already created on your NAS exposing the immich media-location root read-only
  plus its `thumbs`/`encoded-video` as read-write shares. (NAS-side creation is out of scope.)
- The main immich server reachable, with media offload pointed at this Mac.

## Run

    cp media-worker.conf.example media-worker.conf   # then edit
    sudo ./install.sh

Run as the user the worker should run as (via `sudo`, so `SUDO_USER` resolves). On a headless
worker, enable **auto-login** for that user so the agents start unattended.

Already have the storage mounted (NFS, Finder, etc.)? Skip SMB entirely:

    sudo ./install.sh --ro-path /Volumes/immich --thumbs-path /Volumes/immich/thumbs \
      --encoded-path /Volumes/immich/encoded-video

## Verify

    launchctl print "gui/$(id -u)/app.immich.media-worker" | grep state
    curl -s http://localhost:3004/media/ping        # -> {"res":"pong"}
    tail -f /opt/immich-worker/media-worker.log

## Uninstall

    sudo ./uninstall.sh    # boots out both agents, unmounts, deletes /opt/immich-worker
```

- [ ] **Step 2: Point the docs at the installer**

In `docs/docs/features/hardware-transcoding.md`, in the numbered "VideoToolbox on a native macOS media worker" list, change the manual "Run the media worker on the Mac with the following environment, then start it" step to reference the installer. Replace the fenced env block's lead-in with:

```markdown
3. Run the bundled installer on the Mac, which builds the worker, mounts the shares, and
   installs auto-starting LaunchAgents (see `server/install/macos/README.md`):

   ```bash
   cp server/install/macos/media-worker.conf.example server/install/macos/media-worker.conf
   # edit media-worker.conf (MEDIA_LOCATION, SMB_HOST/USER/PASSWORD, share names)
   sudo server/install/macos/install.sh
   ```
```

(Leave the surrounding steps 1, 2, and 4 — the server-side `IMMICH_MEDIA_OFFLOAD_*` config — unchanged.)

- [ ] **Step 3: Verify docs reference resolves**

Run: `grep -n "server/install/macos" docs/docs/features/hardware-transcoding.md`
Expected: at least one match.

- [ ] **Step 4: Commit**

```bash
git add server/install/macos/README.md docs/docs/features/hardware-transcoding.md
git commit -m "docs(install): README + link macOS installer from transcoding guide"
```

---

### Task 9: Operational verification (real Apple Silicon Mac + NAS)

This cannot run in CI; it is the human/agent acceptance checklist on real hardware. Record results; do not check off without observed output.

- [ ] **Step 1: Idempotency** — run `sudo ./install.sh` twice. Second run completes without error; no `chown` recursion into a live mount; both agents still loaded.

- [ ] **Step 2: Mounts live** — `mount | grep smbfs` shows ro/thumbs/encoded; `touch /opt/immich-worker/mnt/thumbs/.probe && rm` succeeds; the same on `/encoded`; writing to `/ro` is refused.

- [ ] **Step 3: Worker up** — `curl -s localhost:3004/media/ping` returns `{"res":"pong"}`; the main server's health probe (`POST /media/health`) returns `healthy: true`.

- [ ] **Step 4: VideoToolbox path** — dispatch a transcode from the server; confirm `media-worker.log` shows the job, an output lands under `encoded-video/` via the read-write mount, and (spot-check ffmpeg invocation/logs) the encoder is `*_videotoolbox`, not software.

- [ ] **Step 5: Self-heal** — `sudo umount -f /opt/immich-worker/mnt/thumbs`; within ~120s `media-mounts.log` shows a remount and the mount is live again, without restarting the worker.

- [ ] **Step 6: Uninstall** — `sudo ./uninstall.sh`; no agents remain (`launchctl print` fails for both labels); no mounts remain; `/opt/immich-worker` gone; NAS shares still present.

- [ ] **Step 7: Commit any fixes** found during operational testing, then mark the plan complete.

---

## Self-Review notes

- **Spec coverage:** preflight/ffmpeg-verify/toolchain/build (Task 6 steps 0–3), SMB mount layer + nsmb + self-heal (Tasks 3,4,6), path-map 3-way split (Task 2 + Task 6 step 4), two agents as user (Tasks 4,5,6), one-shot startup mount (Task 5), idempotency/teardown (Task 6 step 5 + Task 7), escape hatch (Task 6 `--*-path`), docs (Task 8), out-of-scope NAS creation (left untouched). Verified each spec section maps to a task.
- **Placeholders:** plist `@TOKEN@`s are intentional and all substituted in Task 6 (`@INSTALL_DIR@`, `@WORKER_PORT@`, `@PATH_MAP@`, `@LOG_DIR@`, SMB tokens) or Task 5 (`@REPO_SERVER_DIR@`). `OFFLOAD_KEY` handled via PlistBuddy. No unfilled work-item placeholders.
- **Naming consistency:** `derive_path_map`/`require_var` signatures match between `lib.sh` (Task 2) and `install.sh` (Task 6); labels `app.immich.media-worker` / `app.immich.media-mounts` consistent across plists, install, uninstall; `INSTALL_DIR=/opt/immich-worker` and `MOUNT_BASE` consistent across mount script, installer, uninstaller.
- **Known sharp edge to watch during execution:** the `install_plist` `sed` token substitution must not choke on `/` in paths or the `,`/`:` in `PATH_MAP` — `#` is used as the `sed` delimiter; if any value contains `#`, switch the delimiter. Flagged for the implementing agent.
```
