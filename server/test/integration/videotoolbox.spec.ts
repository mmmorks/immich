import { NestFactory } from '@nestjs/core';
import { NestExpressApplication } from '@nestjs/platform-express';
import { spawn } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { MediaWorkerModule } from 'src/app.module';
import { defaults } from 'src/config';
import { TranscodeTarget, VideoCodec } from 'src/enum';
import { LoggingRepository } from 'src/repositories/logging.repository';
import { MediaRepository } from 'src/repositories/media.repository';
import { TranscodeCommand } from 'src/types';
import { hasVideoToolbox, transcodeVideo } from 'src/utils/media';

/**
 * Integration test for Apple Silicon VideoToolbox transcoding. Runs the *real* {@link transcodeVideo}
 * code path against a *real* ffmpeg, asserting that the executor auto-selects VideoToolbox from its
 * own hardware and that the hardware encoder actually succeeds — not a silent software fallback.
 *
 * The decisive signal is the transcode-call count: {@link transcodeVideo} re-invokes ffmpeg on
 * failure (videotoolbox -> sw-decode -> software), so *exactly one* call means the VideoToolbox
 * attempt itself encoded the file. Asserting the output codec alone wouldn't distinguish hardware
 * h264 from a software fallback that also produces h264.
 *
 * Environment-gated: skips on anything that isn't Apple Silicon (where {@link hasVideoToolbox}
 * is false), and skips if the host ffmpeg can't produce a libx264/aac sample, mirroring the
 * environment-skip approach in `media-worker.spec.ts`.
 */
const generateSampleVideo = (path: string): Promise<boolean> =>
  new Promise((resolve) => {
    const proc = spawn(
      process.env.FFMPEG_PATH ?? 'ffmpeg',
      // prettier-ignore
      [
        '-y',
        '-f', 'lavfi', '-i', 'testsrc=duration=1:size=320x240:rate=10',
        '-f', 'lavfi', '-i', 'sine=frequency=1000:duration=1',
        '-c:v', 'libx264', '-pix_fmt', 'yuv420p',
        '-c:a', 'aac',
        '-shortest',
        path,
      ],
      { stdio: 'ignore' },
    );
    proc.on('error', () => resolve(false));
    proc.on('close', (code) => resolve(code === 0));
  });

describe('VideoToolbox transcoding (integration, Apple Silicon)', () => {
  let app: NestExpressApplication;
  let media: MediaRepository;
  let root: string;
  let sampleCounter = 0;

  beforeAll(async () => {
    app = await NestFactory.create<NestExpressApplication>(MediaWorkerModule, { logger: false });
    media = app.get(MediaRepository);
    root = await mkdtemp(join(tmpdir(), 'immich-videotoolbox-integration-'));
  });

  afterAll(async () => {
    await app?.close();
    await rm(root, { recursive: true, force: true });
  });

  // Build a sample, run it through transcodeVideo with VideoToolbox detected, and capture every
  // ffmpeg command actually executed (while still running it).
  const runWithVideoToolbox = async (ffmpeg: typeof defaults.ffmpeg) => {
    const source = join(root, `sample-${sampleCounter++}.mp4`);
    if (!(await generateSampleVideo(source))) {
      return;
    }

    const probed = await media.probe(source);
    const [videoStream] = probed.videoStreams;
    const [audioStream] = probed.audioStreams;

    const commands: TranscodeCommand[] = [];
    const original = media.transcode.bind(media);
    const spy = vitest.spyOn(media, 'transcode').mockImplementation((input, output, command) => {
      commands.push(command);
      return original(input, output, command);
    });

    const output = join(root, `out-${sampleCounter}.mp4`);
    try {
      await transcodeVideo(media, LoggingRepository.create(), source, output, {
        ffmpeg,
        target: TranscodeTarget.All,
        videoStream,
        audioStream,
        // the sender does NOT request videotoolbox; the executor picks it up from its hardware
        videoInterfaces: { dri: [], mali: false, videotoolbox: true },
      });
    } finally {
      spy.mockRestore();
    }

    return { commands, probe: await media.probe(output) };
  };

  it('really encodes H.264 with h264_videotoolbox on the first attempt (no software fallback)', async (ctx) => {
    if (!hasVideoToolbox()) {
      ctx.skip(); // not Apple Silicon — VideoToolbox is unavailable
      return;
    }

    const result = await runWithVideoToolbox({ ...defaults.ffmpeg });
    if (!result) {
      ctx.skip(); // no ffmpeg / libx264 / aac in this environment
      return;
    }

    expect(result.commands).toHaveLength(1); // one call => the videotoolbox attempt succeeded
    expect(result.commands[0].outputOptions).toContain('-c:v h264_videotoolbox');
    expect(result.probe.videoStreams[0].codecName).toBe('h264');
  });

  it('really encodes HEVC with hardware decode (-hwaccel videotoolbox + hevc_videotoolbox)', async (ctx) => {
    if (!hasVideoToolbox()) {
      ctx.skip();
      return;
    }

    const result = await runWithVideoToolbox({
      ...defaults.ffmpeg,
      targetVideoCodec: VideoCodec.Hevc,
      accelDecode: true,
    });
    if (!result) {
      ctx.skip();
      return;
    }

    expect(result.commands).toHaveLength(1);
    expect(result.commands[0].inputOptions).toContain('-hwaccel videotoolbox');
    expect(result.commands[0].outputOptions).toContain('-c:v hevc_videotoolbox');
    expect(result.probe.videoStreams[0].codecName).toBe('hevc');
  });
});
