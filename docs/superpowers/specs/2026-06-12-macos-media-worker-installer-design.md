# macOS Media-Worker Installer — Design

Date: 2026-06-12
Branch: `feat/remote-media-worker-v2.7.5`

## Goal

One committed script that takes an Apple Silicon Mac from a bare immich checkout to a
running, auto-starting, VideoToolbox-accelerated **media worker** — including mounting the
SMB shares the worker reads originals from and writes thumbnails/transcodes to.

The script is **generic and upstreamable**: no TrueNAS `midclt`, no `morkel.me` host, no
account names baked in. It performs Mac-side work only. NAS-side share/user *creation* is
the operator's responsibility (out of scope).

## Constraint that shapes everything

VideoToolbox (`h264_videotoolbox` / `hevc_videotoolbox`) is a macOS-only API that ffmpeg
inside the Linux server container cannot reach. So the worker must run **natively on
macOS**, as the stateless `media-worker` role of the same immich server codebase
(`IMMICH_WORKERS_INCLUDE=media-worker`, `node server/dist/main.js`). VideoToolbox is
auto-detected by the executor (darwin + arm64) — there is nothing to select. See
`2026-06-12-apple-silicon-videotoolbox-design.md`.

The worker is stateless: no Postgres/Redis. `main.ts` already skips all database setup when
`media-worker` is the only role (`requiresDatabase = workers.some(w => w !== MediaWorker)`).

## Location

`server/install/macos/` (a host-side installer, deliberately **not** `server/bin/`, which
holds Linux container runtime entrypoints that ship inside the prod image):

```
server/install/macos/
  install.sh                     # the installer (this design)
  uninstall.sh                   # boots out both agents, removes installed files
  mount-shares.sh                # generic self-healing SMB mount (genericized from smb-worker)
  app.immich.media-worker.plist  # LaunchAgent: the node worker
  app.immich.media-mounts.plist  # LaunchAgent: the SMB mounts
  start-media-worker.sh          # wrapper the worker agent execs (resolves node via mise)
  media-worker.conf.example      # sample config the operator copies + edits
```

## Inputs

Read from environment, overridable by a sourced `media-worker.conf`. The installer validates
required values up front and fails loudly on anything missing or malformed.

| Variable | Default | Purpose |
|---|---|---|
| `MEDIA_LOCATION` | `/data` | The **server's** path-space root (older installs: `/usr/src/app/upload`). Drives the path map. |
| `MOUNT_BASE` | `/opt/immich-worker/mnt` | Where the three shares mount on the Mac. |
| `WORKER_PORT` | `3004` | `IMMICH_MEDIA_WORKER_PORT`. |
| `OFFLOAD_KEY` | (unset) | Optional shared secret (`IMMICH_MEDIA_WORKER_KEY`). |
| `SMB_HOST` | (required for SMB) | NAS hostname. |
| `SMB_USER` | (required for SMB) | SMB account the shares are restricted to. |
| `SMB_PASSWORD` | (required for SMB) | Written to a `0600` file; never echoed; scrubbed from any error output. |
| `SMB_SHARE_RO` / `SMB_SHARE_THUMBS` / `SMB_SHARE_ENCODED` | (required for SMB) | The three share names. |

**Non-SMB escape hatch (keeps it generic):** `--ro-path`, `--thumbs-path`, `--encoded-path`
point at directories that are *already* mounted (NFS, Finder, anything). When all three are
given, the SMB mount step and its LaunchAgent are skipped entirely; the path map is built
from these paths instead of `MOUNT_BASE`.

## Storage layout → path map

immich's media location root holds (per `StorageFolder`): `library/` + `upload/` (originals,
**read**), `thumbs/` (**write**), `encoded-video/` (**write**). The SMB layer exposes these
as three separate mounts — a read-only view of the whole root plus two read-write output
mounts — matching the existing `smb-worker` split:

| Mount | Source | Mode | Holds |
|---|---|---|---|
| `${MOUNT_BASE}/ro` | media-location root | read-only | originals (`library/`, `upload/`) |
| `${MOUNT_BASE}/thumbs` | `<root>/thumbs` | read-write | thumbnails/previews |
| `${MOUNT_BASE}/encoded` | `<root>/encoded-video` | read-write | transcodes |

The installer derives `IMMICH_MEDIA_WORKER_PATH_MAP` from `MEDIA_LOCATION` + the mounts,
relying on the translator's **longest-prefix-wins** ordering so output paths hit their
read-write mounts and everything else falls through to the read-only root:

```
${MEDIA_LOCATION}/thumbs:${MOUNT_BASE}/thumbs,
${MEDIA_LOCATION}/encoded-video:${MOUNT_BASE}/encoded,
${MEDIA_LOCATION}:${MOUNT_BASE}/ro
```

(`PathTranslator` normalizes trailing slashes and sorts by descending `from` length, so the
two specific mappings win over the root.)

## Steps `install.sh` performs

1. **Preflight** — assert `uname -s` = `Darwin` and `uname -m` = `arm64`; assert Homebrew on
   `PATH` (else stop with the one-line install command — we do not auto-install Homebrew, too
   invasive). Validate required inputs.
2. **ffmpeg** — `brew install ffmpeg` if absent, then **verify** the encoders actually exist:
   `ffmpeg -hide_banner -encoders | grep -E 'h264_videotoolbox|hevc_videotoolbox'`. Fail hard
   if not present (a Homebrew ffmpeg without them means a broken install, not a fallback).
3. **Toolchain** — `brew install mise` if absent; `mise install` in the repo to get the
   pinned Node (`24.14.1`, from `mise.toml`) + pnpm. Project-local and self-contained.
4. **Build** — `pnpm install --filter immich --frozen-lockfile` then `nest build`, producing
   `server/dist/main.js`. `sharp` compiles natively for arm64.
5. **SMB mount layer** (skipped when `--*-path` given) — set `/etc/nsmb.conf`
   `signing_required=no` (largest single macOS SMB throughput win; normalized in place, not
   duplicated); lay down `mount-shares.sh` + the password file (`0600`) under `MOUNT_BASE`'s
   parent, all owned by the worker user; install the **mount LaunchAgent** (`RunAtLoad` +
   `StartInterval 120`, self-healing: live mount left alone, stale force-unmounted and
   remounted). Host/user/shares/mount-base are injected via the agent's
   `EnvironmentVariables` (delete-then-add = idempotent).
6. **Derive path map** — emit the longest-prefix triple above into the worker agent's env.
7. **Worker LaunchAgent** — install `app.immich.media-worker.plist` running
   `start-media-worker.sh`. The wrapper first calls the idempotent `mount-shares.sh` **once**
   (a live mount is a no-op, so it is effectively free) to guarantee the mounts exist before
   node starts, then `exec`s the pinned node on `dist/main.js` with
   `IMMICH_WORKERS_INCLUDE=media-worker`, the derived `IMMICH_MEDIA_WORKER_PATH_MAP`,
   `IMMICH_MEDIA_WORKER_PORT`, and `IMMICH_MEDIA_WORKER_KEY` if set. `KeepAlive` with
   crash-restart; `StandardOut/ErrorPath` to a log file. The plist's `PATH` includes
   `/opt/homebrew/bin` so the worker's spawned `ffmpeg`/`ffprobe` resolve (belt-and-braces:
   also set explicit binary paths if the server honors them). The one-shot mount is skipped
   in `--*-path` mode (no SMB layer installed).

## Two LaunchAgents, both as the logged-in user

Per the hard-won lesson in `smb-worker`: macOS only lets the user who *created* a network
mount access it, so a root LaunchDaemon's mounts are unreadable by a non-root worker.
Therefore **both** agents run as the worker user, bootstrapped into `gui/<uid>`. On a
dedicated worker box, enable **auto-login** so they start unattended. The installer resolves
the user from `SUDO_USER` (the SMB step needs root for `/etc/nsmb.conf`), hands ownership of
the install/mount tree to that user, and `bootout` before `bootstrap` for idempotency.

Why two agents, not one: the mounter and the worker have incompatible launchd lifecycles. The
mounter is a **periodic batch job** (`RunAtLoad` + `StartInterval 120`, each run mounts and
*exits*) — macOS `soft` smbfs mounts go stale on a dropped link and do not self-revive, so the
120s remount loop is load-bearing. The worker is a **persistent `KeepAlive` daemon**. A single
plist has one `ProgramArguments` and one lifecycle; unifying would either lose the periodic
self-heal (wrapper-then-exec-node) or hand-roll process supervision in bash. Separation also
isolates failures (a mount flap does not bounce the worker; a worker crash does not tear down
the shared mounts) and cleanly reuses the `smb-worker` agent pattern.

Ordering: the worker depends on the mount paths existing. We do **not** add a launchd
dependency primitive (there is no clean "after mount" hook). Two layers cover it: (a) the
worker's startup wrapper calls the idempotent `mount-shares.sh` once before exec'ing node
(step 7), and (b) the worker's own `/media/health` probe fails when a mount is
missing/misconfigured, so the main server doesn't route work to it until mounts are up. The
mount agent's `RunAtLoad` + 120s self-heal recovers any later drop independently.

## Idempotency & teardown

- Re-runnable: unmount-before-chown (never `chown -R` into a live read-only SMB mount),
  delete-then-add plist env, `bootout` before `bootstrap` — mirroring the existing installer.
- `uninstall.sh`: boots out both agents from `gui/<uid>`, force-unmounts the three mounts,
  removes the install tree and both plists. Touches **nothing** on the NAS.

## Reused, genericized from `~/Code/my-scripts/truenas/immich/smb-worker`

The mount script and its agent are lifted into the immich repo with all environment
specifics parameterized:

- `mount-shares.sh` — same self-healing `mount_smbfs` loop, same password-scrubbing of
  stderr, same stale-mount detection; `SMB_HOST`/`SMB_USER`/share names/`MOUNT_BASE` come
  from the agent env instead of hardcoded `truenas`/`immichworker`/`/opt/immich-worker`.
- The `nsmb.conf` signing normalization and the unmount-before-chown ordering carry over
  verbatim (they are environment-neutral).

The operator's NAS-side `01-create-smb-user.sh` / `02-create-shares.sh` remain in
`my-scripts` and are unchanged — they are the out-of-scope prerequisite.

## Tests / verification

This is shell + plist, not server code, so verification is operational:

- `install.sh` run twice in a row succeeds (idempotency).
- After install: both agents `print` in `gui/<uid>`; the three mounts are live; the worker
  answers `GET /media/ping` and `POST /media/health` returns `healthy: true`.
- `ffmpeg -encoders` shows the VideoToolbox encoders before the worker is even started
  (preflight gate).
- A transcode job dispatched from the server lands an output in `encoded-video/` via the
  read-write mount, and the path-map translation resolves originals through the read-only
  mount.
- `uninstall.sh` leaves no agents loaded and no mounts.

## Out of scope

- NAS-side SMB user/share creation (operator's existing scripts or any server).
- Non-Apple-Silicon Macs (Intel has no VideoToolbox encode benefit worth this path).
- Packaging an ffmpeg with immich; relies on Homebrew's VideoToolbox-enabled build.
- A root LaunchDaemon / boot-before-login operation (macOS network-mount ownership rules
  make this strictly worse; auto-login is the supported headless answer).
- Upstreaming the operator's TrueNAS provisioning.

## Scope summary

New directory `server/install/macos/` with 7 files; reuses the genericized mount layer from
`smb-worker`. **No** server/TypeScript changes — the worker role, path translator, and
VideoToolbox auto-detection already exist on this branch. Pure host-side packaging.
