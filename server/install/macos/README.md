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
