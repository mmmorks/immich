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
