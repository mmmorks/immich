# Apple Silicon (VideoToolbox) Transcoding Acceleration — Design

Date: 2026-06-12
Branch: `feat/remote-media-worker-v2.7.5`

## Goal

Add Apple Silicon hardware-accelerated video transcoding to immich via ffmpeg's
VideoToolbox encoders (`h264_videotoolbox`, `hevc_videotoolbox`). Acceleration is
**auto-detected by the machine doing the work** (Apple Silicon) rather than configured
globally — see the Revision below.

## Revision (auto-detection, supersedes the global-setting approach)

Originally this added `videotoolbox` as a global admin-selectable acceleration option.
That was the wrong altitude: `accel` was a single instance-wide setting, but VideoToolbox
is a property of the *specific machine* executing the transcode. Selecting it globally
would make non-macOS executors (the Linux server's local fallback, or Linux workers) try
VideoToolbox and waste a failing ffmpeg attempt before falling back to software.

It is now **auto-detected by the executor and transparent to the sender**:

- `VideoInterfaces` gains a `videotoolbox` flag, detected from the host platform
  (`process.platform === 'darwin' && process.arch === 'arm64'`) in `detectVideoInterfaces`
  / `hasVideoToolbox()`.
- `transcodeVideo` resolves the effective accel: if `videoInterfaces.videotoolbox` is set,
  it overrides `ffmpeg.accel` to `videotoolbox` regardless of what the sender configured.
  Other accelerators stay caller-driven. The runtime fallback chain is unchanged.
- There is **no admin dropdown option** for VideoToolbox (the global selection was removed).
  The enum value stays internal — it is how `transcodeVideo` requests the config class.

Health-check note: the remote media worker's `/media/health` probe only validates storage
(read-back token + writable output dirs); it performs no acceleration-capability negotiation,
and `accel` is never passed to it. We deliberately did **not** add capability checking to the
health probe — auto-detection at the executor makes the sender's accel irrelevant, which solves
the same problem more simply.

## Constraint that shapes everything

VideoToolbox is a **macOS-only** API. ffmpeg inside the Linux server container
cannot reach Apple Silicon's media engine. Therefore ffmpeg must run **natively on
macOS**. We reuse the **remote media worker** already present on this branch:

- The Dockerized (Linux) server dispatches a `TranscodeRequest` — carrying the
  `SystemConfigFFmpegDto` ffmpeg config (codec, crf, etc.) — over HTTP to a worker process
  running **natively on macOS**.
- The worker builds the ffmpeg command with the same `BaseConfig.create()` code path
  used everywhere, and runs a native, VideoToolbox-enabled ffmpeg.
- The worker detects its own hardware (Apple Silicon) and `transcodeVideo` auto-selects
  VideoToolbox — the server's configured `accel` is not involved (see Revision above).

## Decisions (from brainstorming)

- **Codecs:** H.264 + HEVC (VideoToolbox has no VP9/AV1 encoder).
- **Decode path:** Implement both variants; `accelDecode=true` (full hardware
  decode + encode) is the default, matching other accelerators.
- **HDR:** CPU tone-mapping via the existing `tonemapx` filter (HDR→SDR).

## Components

### New config classes — `server/src/utils/media.ts`

**`VideotoolboxSwDecodeConfig extends BaseHWConfig`** (hardware encode, software decode):

- `getSupportedCodecs()` → `[VideoCodec.H264, VideoCodec.Hevc]`.
- `getDevice()` → `''`. VideoToolbox needs no `/dev/dri` device. Critically this
  **does not throw** (mirroring `NvencSwDecodeConfig.getDevice()` returning `'0'`).
  This matters because `transcodeVideo()` builds the command *outside* its try/catch
  ("a failure is fatal"); if `getDevice()` threw on the Linux server's local-fallback
  path, the whole transcode would fail hard with no software fallback. By not throwing,
  the command builds, and if the `*_videotoolbox` encoder is unavailable ffmpeg fails
  at *runtime* and the existing fallback chain drops to software. Consequence: **no
  changes to `VideoInterfaces` / `detectVideoInterfaces` are needed.**
- `getVideoCodec()` → inherited from `BaseHWConfig`, yields `h264_videotoolbox` /
  `hevc_videotoolbox` (base appends `_${config.accel}`).
- `getFilterOptions()` → inherited base CPU path: `scale=...` + `tonemapx` for HDR→SDR.
- `getPresetOptions()` → `[]` (VideoToolbox has no x264-style presets).
- `getBitrateOptions()` → override (see Quality mapping below).

**`VideotoolboxHwDecodeConfig extends VideotoolboxSwDecodeConfig`** (full hw decode +
encode — the `accelDecode=true` default):

- Only override: `getBaseInputOptions()` →
  `['-hwaccel videotoolbox', ...this.getInputThreadOptions()]`.
- Deliberately **omits** `-hwaccel_output_format videotoolbox`, so ffmpeg auto-downloads
  decoded frames to system memory. This lets the inherited CPU `scale`/`tonemapx`
  filters operate, after which the `*_videotoolbox` encoder re-uploads internally. Keeps
  the hw-decode variant a thin delta and avoids fragile GPU-frame filtering.

**Switch case** in `BaseConfig.getHWCodecConfig()`:

```ts
case TranscodeHardwareAcceleration.Videotoolbox: {
  handler = config.accelDecode
    ? new VideotoolboxHwDecodeConfig(config, interfaces)
    : new VideotoolboxSwDecodeConfig(config, interfaces);
  break;
}
```

### Quality mapping

VideoToolbox encoders do **not** accept CRF. Strategy in `getBitrateOptions()`:

- When `maxBitrate` is configured → VBR: `-b:v`/`-maxrate`/`-bufsize` (mirrors the
  bitrate-constrained branch of other configs).
- Otherwise → constant quality `-q:v <n>`, where `n` is mapped from immich's `crf`
  (0–51, lower = better) onto VideoToolbox's `-q:v` scale (1–100, higher = better).
  Default formula: `q = clamp(round((51 - crf) / 51 * 100), 1, 100)`. Flagged as a
  value to validate empirically; encoders accept `-q:v` only on Apple Silicon.
- Two-pass stays disabled (base `eligibleForTwoPass()` already returns `false` for any
  non-`disabled` accel).

### Executor auto-detection

- `server/src/types.ts`: `VideoInterfaces` gains `videotoolbox: boolean`.
- `server/src/utils/media.ts`: `hasVideoToolbox()` (`darwin` + `arm64`); `detectVideoInterfaces`
  returns the flag; `transcodeVideo` overrides `ffmpeg.accel` → `videotoolbox` when the flag is set.
- `server/src/services/media.service.ts`: `onBootstrap` populates `videotoolbox` via
  `hasVideoToolbox()` so the local path is also covered when the server itself runs on Apple Silicon.

### Enum / API

- `server/src/enum.ts`: add `Videotoolbox = 'videotoolbox'` to `TranscodeHardwareAcceleration`
  (internal mechanism only — `transcodeVideo` sets it; it is not offered in the admin UI).
- Generated artifacts reflect the enum: `open-api/immich-openapi-specs.json`,
  `open-api/typescript-sdk/src/fetch-client.ts`, and `mobile/openapi/.../transcode_hw_accel.dart`
  gain `"videotoolbox"`. (Hand-edited here because the generator needs a DB + `tsx`; running
  `make open-api` reproduces them.)
- **No** web dropdown / i18n changes: VideoToolbox is auto-detected, not user-selected.

### Tests — `server/src/services/media.service.spec.ts`

A `videotoolbox` block mirroring the NVENC/VAAPI tests, asserting on the generated
command:
- H.264 → `-c:v h264_videotoolbox`.
- HEVC → `-c:v hevc_videotoolbox` + `-tag:v hvc1`.
- hw-decode variant adds `-hwaccel videotoolbox` to `inputOptions`.
- HDR source emits a `tonemapx` filter.
- `-q:v` constant quality when no `maxBitrate`; VBR (`-b:v`/`-maxrate`/`-bufsize`) when
  `maxBitrate` set.
- no `-preset` in output options; `twoPass: false`.
- unsupported target codec (e.g. VP9) is rejected (so the fallback chain engages).

### Docs — `docs/docs/features/hardware-transcoding.md`

Add VideoToolbox to the supported-APIs list with the prerequisite that it runs **only
via a native macOS remote media worker** with a VideoToolbox-enabled ffmpeg (e.g.
Homebrew `ffmpeg`), plus the `"accel": "videotoolbox"` config-file snippet. Verify
during implementation how the native worker locates its ffmpeg binary and document it.

## Scope summary

8 touch points: enum, `media.ts` (2 classes + switch), tests, OpenAPI spec +
regenerated SDK, web dropdown, `en.json`, docs. **No** DB migration, **no** worker code
changes, **no** changes to hardware detection.

## Out of scope

- ProRes / VP9 / AV1 VideoToolbox encoding (no encoder exists).
- GPU-resident filtering (`scale_vt`, `tonemap_videotoolbox`).
- Packaging a VideoToolbox-enabled ffmpeg with immich; relies on the host's native ffmpeg.
