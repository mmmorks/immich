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
