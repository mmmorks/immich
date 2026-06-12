# Remote Media Processing Worker — Design

**Date:** 2026-06-11
**Status:** Approved design, pending implementation plan

## Problem

Immich already offloads ML inference (CLIP, facial recognition, OCR) to a stateless
Python microservice that the server reaches over HTTP. The other CPU/GPU-intensive
work — **video transcoding** and **thumbnail/preview generation** — still runs only in
the main server's `microservices` worker, which is a problem when the server runs on an
underpowered host (NAS, SBC, mini-PC).

We want to offload transcoding and thumbnail generation to a beefier remote machine,
**without giving that machine direct access to postgres or redis**, mirroring how the ML
service already works.

### Goals

- Run video transcoding, video thumbnails, and image thumbnails/previews on a remote worker.
- The remote worker needs **no** postgres or redis access.
- Minimal data over the wire (the main host is the weak link — we must not proxy
  gigabytes of video through it).
- Fall back to local processing on the main host when no remote worker is available.

### Non-goals (v1)

- Authentication beyond an optional shared secret (trusted-network posture, like ML).
- Offloading non-media work (metadata extraction, search, etc.).
- Active health-probing of external-library storage roots (see §6).

## Key constraints discovered

### The offload boundary must be the logical operation, not the `MediaRepository` method

`MediaService.generateImageThumbnails` (`server/src/services/media.service.ts:308`) decodes
the original **once** into a large raw RGB buffer (`data`) and reuses that in-memory buffer
for up to four operations — thumbhash, thumbnail, preview, fullsize
(`media.service.ts:339-363`). Offloading each `MediaRepository` method individually would
round-trip that giant decoded buffer over HTTP through the weak host repeatedly, defeating
the purpose.

Therefore the offload seam is at the **logical-operation level**, where only small data
crosses the wire:

| Operation        | Sent to worker                              | Returned from worker            |
|------------------|---------------------------------------------|---------------------------------|
| transcode        | input path, output path, ffmpeg command     | status (+ progress)             |
| video thumbnails | original path, output paths, ffmpeg config  | thumbhash (~32 B), dimensions   |
| image thumbnails | original path, output paths, image config   | thumbhash (~32 B), dims, files  |

The worker reads originals from the shared mount, runs the entire
decode-once-produce-many pipeline locally, writes all outputs to the shared mount, and
returns only tiny JSON. **The server still computes everything that needs the DB** (output
paths via `StorageCore`, ffmpeg commands from stored probe metadata, format/quality config)
and passes them in the request. The worker needs zero DB/redis access.

## Architecture

A new stateless **`media-worker` role** of the existing `immich-server` image. Run it on the
beefy box with `IMMICH_WORKERS_INCLUDE=media-worker`; it serves HTTP, mounts the same
storage, and never connects to postgres or redis. The main host's `microservices` worker
keeps owning every BullMQ job and every DB write — it delegates the CPU-heavy processing
over HTTP, mirroring `MachineLearningRepository`.

```
Main host (underpowered)                       Beefy box
┌─────────────────────────────┐                ┌──────────────────────────┐
│ Microservices worker        │                │ media-worker role        │
│  media.service              │  POST /media/*  │  (same image, no DB/redis)│
│   → MediaDispatcher ────────┼───HTTP─────────▶│  MediaWorkerController    │
│       ├ remote? & healthy   │◀──thumbhash/────│   → MediaProcessingService│
│       └ else local processor│   status (tiny) │      sharp/ffmpeg/exiftool│
│  owns BullMQ + all DB writes│                │   PathTranslator          │
└──────────────┬──────────────┘                └────────────┬─────────────┘
               │  reads/writes by path (server space)        │ reads/writes (translated)
               └──────────────► shared storage mount ◀────────┘
```

**Packaging decision:** same image + new worker role, *not* a separate microservice. Media
processing is already TypeScript in the server (unlike ML, which had to be Python).
Reusing the image keeps `sharp`/`ffmpeg`/`exiftool` versions locked in step (so remote and
local output are byte-identical) and reuses the existing multi-worker machinery. The
existing `MaintenanceModule` (`server/src/app.module.ts:111-144`) is the precedent: a
slimmed module with a curated provider list, its own controller, and its own auth guard.

## Components

### 1. `MediaProcessingService` (new, pure, no DB/redis) — the critical refactor

Today the decode-once-produce-many pipeline lives inside `MediaService`
(`generateImageThumbnails`, `generateVideoThumbnails`, the transcode call), tangled with DB
lookups and `StorageCore` path logic. Split that file along its natural seam:

- **`MediaService`** (stays on host, has DB): gather asset data, compute output **paths**
  (`StorageCore`), compute **config**/ffmpeg **commands** from stored probe metadata → call
  the dispatcher → write results (thumbhash, file rows, dimensions) to the DB.
- **`MediaProcessingService`** (new, pure): input `{ inputPath, outputPaths, config/command }`;
  runs the `sharp`/`ffmpeg`/`exiftool` pipeline against the (translated) FS; returns only
  `{ thumbhash, dimensions, filesWritten }`. Used **identically** by the local path and the
  worker, guaranteeing identical output regardless of where it runs.

This refactor is the bulk of the work and is independently valuable (it untangles
`media.service.ts`, currently ~34 KB).

### 2. Worker side — module, controller, endpoints

- New `ImmichWorker.MediaWorker = 'media-worker'` (auto-picked up by `WORKER_TYPES` in
  `server/src/repositories/config.repository.ts:146`).
- New `server/src/workers/media-worker.ts` bootstrap (modeled on `microservices.ts`),
  listening on a fixed port (default **3004**, `IMMICH_MEDIA_WORKER_PORT`).
- New `MediaWorkerModule` (in `app.module.ts`, modeled on `MaintenanceModule`): imports
  **neither** `bullImports` **nor** `KyselyModule`. Providers: `MediaProcessingService`,
  `MediaRepository`, `StorageRepository`, `LoggingRepository`, `ConfigRepository`,
  `ProcessRepository`, `PathTranslator`, `MediaWorkerController`, auth guard.
- Endpoints (mirroring ML's `/ping` + `/predict`):
  - `GET /ping` — liveness (process up).
  - `POST /media/health` — readiness round-trip (see §6).
  - `POST /media/transcode` — `{ inputPath, outputPath, command }` → **NDJSON stream** of
    progress heartbeats ending in a terminal `{status}` (handles minute-long jobs; a socket
    close without a terminal event = failure on the client).
  - `POST /media/thumbnails/video` — `{ originalPath, outputs, ffmpegCommands }` →
    `{ thumbhash, dimensions }`.
  - `POST /media/thumbnails/image` — `{ originalPath, outputs, imageConfig }` →
    `{ thumbhash, fullsizeDimensions, filesWritten }`.

### 3. Host side — dispatcher, client repository, config

- New `MediaProcessingRepository` (client) modeled on `MachineLearningRepository`
  (`server/src/repositories/machine-learning.repository.ts`): a `healthyMap`, periodic
  readiness checks, and a list of `urls`. Improvement over ML: **round-robin among healthy
  workers** (ML always hits the first healthy URL — fine for fast inference, poor for
  minute-long transcodes).
- New `MediaDispatcher` with one method per operation. Each: if offload enabled **and** a
  healthy worker exists → POST; on any failure or no healthy worker → **fall back to the
  local `MediaProcessingService`**. `MediaService` calls the dispatcher, never the processor
  directly.
- New `media` config block in `SystemConfig`, shaped like `machineLearning`
  (`server/src/config.ts:74-104`): `{ enabled, urls, availabilityChecks: { enabled, timeout,
  interval } }`, surfaced in admin system settings.

## Hardware-acceleration semantics (behavior change)

Transcode hardware-accel config (NVENC/QSV/VAAPI) currently describes the *host*. With
offload, the ffmpeg work runs on the *worker*, so that config now describes the **worker's**
hardware; `ffmpeg.accel` must match the worker box when offload is enabled (documented).

Today `handleVideoConversion` (`media.service.ts:615+`) retries with software decode/encode
on hardware failure. To preserve that across the HTTP boundary, **move the accel-fallback
retry chain into `MediaProcessingService`** so the worker (which alone knows its own
hardware) handles its own hw→sw fallback internally; the host sends only the base command.
This is also a cleanup.

## Operational constraints, error handling, security

### Worker-side path translation

The server passes its own paths verbatim (e.g. `/usr/src/app/upload/...`). The **worker** is
configured with one or more prefix mappings via `IMMICH_MEDIA_WORKER_PATH_MAP` (e.g.
`"/usr/src/app/upload:/mnt/immich/upload"`; multiple mappings supported, **longest prefix
wins**). A `PathTranslator` applied at the worker's edge (in `MediaWorkerController`,
*before* any FS access) rewrites **every** path field in the request — inputs *and* outputs —
from the server's path space into the worker's local mount. Properties:

- Translation is **entirely worker-local**; the main host needs zero knowledge of the
  worker's layout, and the system config gains nothing about paths.
- Read and write use the **same** mapping, so outputs land where the server expects when it
  later reads them back at its own path (no reverse translation needed).
- Supports **multiple roots** (upload library, external libraries, thumbs, encoded-video).
- **No mapping configured / no prefix match → pass through unchanged**, so identical-path
  setups are the zero-mapping special case (no behavior change for users who don't need it).
- A path matching **no** mapping when mappings *are* configured → **log a warning and pass
  through** (degrades to a clear "file not found" rather than a silent wrong-path write).

### Storage-aware health check (host-driven token round-trip)

Liveness and readiness are separate:

- `GET /ping` — liveness (process up).
- `POST /media/health` — readiness, takes `{ probePath, token }`, returns
  `{ healthy, checks: { read, write, translatedPath } }`.

The round-trip, driven by the client's periodic availability check:

1. The **server** maintains a tiny probe file in *its own* path space under the managed media
   root — `<IMMICH_MEDIA_LOCATION>/.immich/media-worker-probe` containing a per-process
   random token (written at `setup()`; rewritten if a check reports it missing).
2. On each tick, the server POSTs `/media/health` with that **server-space path** and the
   expected token.
3. The **worker** runs the path through `PathTranslator`, then:
   - **read check** — reads the translated probe file and confirms the token matches →
     proves *same underlying storage* + correct translation.
   - **write check** — writes and deletes a sibling temp file → proves output roots are
     writable (not read-only).
4. The worker is marked healthy **only if both pass**. Any failure (mount missing, token
   mismatch = translation maps to the wrong storage, write denied) → unhealthy → excluded
   from dispatch → work goes to another healthy worker or falls back to local.

This catches the failure modes translation introduces: a mapping pointed at the wrong
directory yields a **token mismatch**, not a silent wrong-file read/write.

**Scope:** the active read+write probe covers the **managed media root** (originals, thumbs,
encoded-video — all under `IMMICH_MEDIA_LOCATION`). **External-library roots** are
user-defined, often read-only, and potentially numerous, so they are **not** part of the
active probe in v1; a missing external mapping surfaces at job time as a clear translated
"file not found" → fallback.

### Atomic outputs

The worker writes to a temp file and renames on success (rename target is the *translated*
path), so a dropped connection or crash never leaves a half-written thumbnail/video on the
shared mount. Client-detected failure retries (possibly falling back to local).

### Security

Mirror ML's trusted-network posture by default; add an *optional* shared-secret header
(`x-immich-media-key`) checked by the worker's auth guard. The worker is a trusted node
(shared-FS write access) — documented.

## Testing

- **Unit** — `MediaProcessingService` (pure, easy to test); `PathTranslator`
  (multi-mapping longest-prefix, no-match passthrough/warning, read+write symmetry);
  `MediaDispatcher` fallback + health gating with mocked `fetch` (mirror
  `machine-learning.repository.spec`).
- **Health** — healthy round-trip; token mismatch (wrong mapping) → unhealthy; read-only
  mount → unhealthy; unreachable → unhealthy → fallback exercised.
- **Worker controller e2e** — process a sample image/video in a tmp shared dir; assert
  output files + thumbhash match local processing byte-for-byte.
- **Regression** — existing media e2e must pass unchanged with offload disabled (the
  default).

## Phased delivery

Ordered by increasing buffer-pipeline complexity:

1. **Scaffolding + transcode offload** — new worker role, `MediaWorkerModule`, `/ping`,
   `/media/health`, config block, client repository + dispatcher with the token round-trip,
   `PathTranslator`; transcode is the cleanest (pure path-in/path-out).
2. **Video thumbnails** offload.
3. **Image thumbnails** offload (requires the full §1 decode-once pipeline extraction).
4. **Hardening** — round-robin/multi-worker, optional shared-secret auth, admin UI
   settings, docs.

## Open questions / accepted judgment calls

- No-match path when mappings are configured → **warn and pass through** (accepted).
- External-library roots **not** actively health-probed in v1; surface lazily at job time
  (accepted).
