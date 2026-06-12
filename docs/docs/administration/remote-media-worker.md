# Remote Media Worker

The **media worker** is a stateless role of the `immich-server` image that runs the
CPU/GPU-intensive media work — **video transcoding** and **thumbnail/preview generation** —
on a separate machine, reachable over HTTP. It is the media-processing counterpart to the
[machine learning](/features/ml-hardware-acceleration) service.

This is useful when the main Immich server runs on a low-power host (NAS, SBC, mini-PC) and
you have a beefier machine (e.g. with a transcoding GPU) you want to offload media work to.

:::info Stateless by design
A media worker needs **no access to PostgreSQL or Redis**. The main server keeps owning the
job queue and all database writes; it only delegates the heavy processing over HTTP. The
worker reads originals and writes outputs (thumbnails, encoded videos) directly on the
**shared storage mount**.
:::

## How it works

1. The main server's `microservices` worker picks up a thumbnail or transcode job as usual.
2. If media offload is enabled and a healthy worker is reachable, it sends the job
   parameters (input/output paths and processing config) to the worker over HTTP.
3. The worker reads the original from the shared mount, processes it, writes the outputs back
   to the shared mount, and returns a small result (e.g. the thumbhash).
4. The main server records the result in the database.

If no healthy worker is available, the main server **falls back to processing the job
locally**, so media is always processed even during a worker outage.

## Requirements

- The worker must mount the **same storage** as the main server (the upload/library location
  and the thumbs/encoded-video folders), via NFS, SMB, a cluster filesystem, etc.
- The originals/library folder only needs to be **readable** by the worker; the `thumbs` and
  `encoded-video` folders must be **read-write**. A split mount (e.g. a read-only library next
  to read-write output folders) is fully supported.
- The worker and main server must be on a trusted network (or use the shared-secret key
  below). The worker has read/write access to your media, so treat it as a trusted node.

## Running a media worker

On the beefy box, run the `immich-server` image with the `media-worker` role and **no**
database/redis configuration:

```yaml
services:
  immich-media-worker:
    container_name: immich_media_worker
    image: ghcr.io/immich-app/immich-server:release
    environment:
      IMMICH_WORKERS_INCLUDE: 'media-worker'
      # Map the main server's paths to this host's mount (see "Path translation" below)
      IMMICH_MEDIA_WORKER_PATH_MAP: '/usr/src/app/upload:/mnt/immich/upload'
      # Optional shared secret; must match the server's IMMICH_MEDIA_WORKER_KEY
      # IMMICH_MEDIA_WORKER_KEY: 'a-long-random-string'
    volumes:
      - /mnt/immich/upload:/mnt/immich/upload
    ports:
      - 3004:3004
    # Add device mappings (e.g. /dev/dri) here for hardware-accelerated transcoding
    restart: always
```

A media-worker-only container never connects to the database, so it can run on a host with no
access to your Postgres/Redis at all.

### Worker environment variables

| Variable                       | Description                                                                 | Default |
| ------------------------------ | --------------------------------------------------------------------------- | ------- |
| `IMMICH_WORKERS_INCLUDE`       | Set to `media-worker` to run this role.                                     |         |
| `IMMICH_MEDIA_WORKER_PORT`     | Port the worker listens on.                                                 | `3004`  |
| `IMMICH_MEDIA_WORKER_PATH_MAP` | Comma-separated `from:to` prefix mappings (see below).                      |         |
| `IMMICH_MEDIA_WORKER_KEY`      | Optional shared secret required in the `x-immich-media-key` request header. |         |

## Enabling offload on the main server

Point the main server at one or more media workers. This is part of the system config:

```json
{
  "media": {
    "enabled": true,
    "urls": ["http://immich-media-worker:3004"],
    "availabilityChecks": {
      "enabled": true,
      "timeout": 2000,
      "interval": 30000
    }
  }
}
```

You can also enable it with the `IMMICH_MEDIA_OFFLOAD_ENABLED` and `IMMICH_MEDIA_OFFLOAD_URL`
environment variables on the main server. When multiple URLs are configured, jobs are
distributed across healthy workers in a round-robin fashion.

If you use the shared secret, set `IMMICH_MEDIA_WORKER_KEY` on the main server too so it sends
the matching header.

## Path translation

The main server passes paths in **its own** path space (e.g. `/usr/src/app/upload/...`). If
the worker mounts the same storage at a **different** path, configure
`IMMICH_MEDIA_WORKER_PATH_MAP` so the worker rewrites paths to its local mount before reading
or writing:

```
IMMICH_MEDIA_WORKER_PATH_MAP="/usr/src/app/upload:/mnt/immich/upload"
```

- Multiple mappings are comma-separated; the **longest matching prefix** wins.
- If the worker mounts storage at the **same** path as the server, you can omit this entirely.
- A path that matches no configured mapping is used unchanged (and a warning is logged).

## Health checks

The main server periodically verifies each worker with a storage-aware check, not just a
ping: it writes a small probe file into the `thumbs` folder and asks the worker to read it
back (through path translation) and to confirm that **each managed output root** (`thumbs` and
`encoded-video`) is writable. A worker is only used if the read **and** all write checks pass.
This means a worker with a missing/misconfigured mount, a wrong path mapping, or a read-only
output folder marks itself unhealthy and is skipped automatically — work goes to another worker
or falls back to local processing. The originals/library folder is not write-probed (it only
needs to be readable); a bad mapping there surfaces at job time as a fallback.

## Hardware acceleration

Because transcoding runs on the worker, the FFmpeg
[hardware acceleration](/features/hardware-transcoding) settings in your system config now
describe the **worker's** hardware. Map the appropriate devices (e.g. `/dev/dri`) into the
media-worker container, and make sure the configured acceleration method matches what the
worker box supports. The worker performs its own hardware → software fallback if accelerated
transcoding fails.
