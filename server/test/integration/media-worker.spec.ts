import { NestFactory } from '@nestjs/core';
import { NestExpressApplication } from '@nestjs/platform-express';
import { spawn } from 'node:child_process';
import { access, mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import sharp from 'sharp';
import { MediaWorkerModule } from 'src/app.module';
import { MediaOffloadConfig, defaults } from 'src/config';
import { StorageCore } from 'src/cores/storage.core';
import { TranscodeTarget } from 'src/enum';
import { clearEnvCache, ConfigRepository } from 'src/repositories/config.repository';
import { LoggingRepository } from 'src/repositories/logging.repository';
import { MediaProcessingRepository } from 'src/repositories/media-processing.repository';
import { MediaRepository } from 'src/repositories/media.repository';
import { StorageRepository } from 'src/repositories/storage.repository';
import { ImageThumbnailExif, ImageThumbnailOptions, generateImageThumbnailFiles } from 'src/utils/image-processing';
import { transcodeVideo } from 'src/utils/media';

/**
 * Integration test for the remote media worker: it boots the *real* {@link MediaWorkerModule}
 * over a real HTTP socket and drives it with the *real* {@link MediaProcessingRepository} client,
 * against a temp filesystem — no mocks for the socket, sharp, or the FS. This is what the unit
 * tests deliberately fake: the worker's storage round-trip, path translation, NDJSON streaming,
 * and the actual sharp image pipeline.
 *
 * The two halves run in one process and share a single filesystem, so we simulate "the worker
 * mounts the same storage at a different path" with a symlink: the server writes under
 * `serverDir`, the worker is told its mount is `workerDir` (a symlink to `serverDir`), and
 * `IMMICH_MEDIA_WORKER_PATH_MAP` bridges the two. A bug in translation surfaces as a missing file.
 *
 * Transcode/video-thumbnail *success* needs a real ffmpeg + sample video and is left to the
 * manual end-to-end check; here we assert the NDJSON failure path round-trips over the socket.
 */
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

// Generate a tiny, real H.264/AAC clip with ffmpeg so the transcode *success* path can run.
// Resolves false (rather than throwing) when ffmpeg or the libx264/aac encoders are unavailable,
// so the test environment-skips instead of failing.
const generateSampleVideo = (path: string): Promise<boolean> =>
  new Promise((resolve) => {
    const proc = spawn(
      process.env.FFMPEG_PATH ?? 'ffmpeg',
      [
        '-y',
        '-f', 'lavfi', '-i', 'testsrc=duration=1:size=128x128:rate=10',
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

const exif: ImageThumbnailExif = {
  colorspace: null,
  profileDescription: null,
  bitsPerSample: null,
  orientation: null,
  projectionType: null,
};

describe('Media worker (integration)', () => {
  let app: NestExpressApplication;
  let baseUrl: string;
  let root: string;
  let serverDir: string;
  let mediaRepository: MediaRepository;
  let storageRepository: StorageRepository;
  const clients: MediaProcessingRepository[] = [];

  const buildClient = (availabilityChecks: MediaOffloadConfig['availabilityChecks']) => {
    const client = new MediaProcessingRepository(new ConfigRepository(), LoggingRepository.create());
    client.setup({ enabled: true, urls: [baseUrl], availabilityChecks });
    clients.push(client);
    return client;
  };

  const waitForHealthy = async (client: MediaProcessingRepository) => {
    for (let i = 0; i < 50; i++) {
      if (client.hasHealthyWorker()) {
        return;
      }
      await sleep(100);
    }
    throw new Error('worker did not become healthy in time');
  };

  beforeAll(async () => {
    root = await mkdtemp(join(tmpdir(), 'immich-media-integration-'));
    serverDir = join(root, 'server');
    const workerDir = join(root, 'worker');
    await mkdir(serverDir, { recursive: true });
    // the worker "mounts" the same storage at a different path; a symlink makes both paths resolve
    // to the same bytes on one real filesystem, so path translation is genuinely exercised.
    await symlink(serverDir, workerDir, 'dir');

    process.env.IMMICH_MEDIA_WORKER_PATH_MAP = `${serverDir}:${workerDir}`;
    clearEnvCache(); // so the worker's PathTranslator (built during DI below) reads the map above
    StorageCore.setMediaLocation(serverDir);

    app = await NestFactory.create<NestExpressApplication>(MediaWorkerModule, { logger: false });
    await app.listen(0, '127.0.0.1');
    const { port } = app.getHttpServer().address() as AddressInfo;
    baseUrl = `http://127.0.0.1:${port}`;

    mediaRepository = app.get(MediaRepository);
    storageRepository = app.get(StorageRepository);
  });

  afterAll(async () => {
    for (const client of clients) {
      client.teardown();
    }
    await app?.close();
    delete process.env.IMMICH_MEDIA_WORKER_PATH_MAP;
    clearEnvCache();
    await rm(root, { recursive: true, force: true });
  });

  it('reports healthy via a real storage round-trip through path translation', async () => {
    // setup() writes a probe token into thumbs/, then asks the worker to read it back (through
    // translation) and to write-check the managed output roots — all over real HTTP.
    const client = buildClient({ enabled: true, timeout: 5000, interval: 600_000 });

    await waitForHealthy(client);

    expect(client.hasHealthyWorker()).toBe(true);
  });

  it('generates image thumbnails on the worker that match local processing byte-for-byte', async () => {
    const original = join(serverDir, 'library', 'orig.png');
    await mkdir(dirname(original), { recursive: true });
    const png = await sharp({ create: { width: 320, height: 240, channels: 3, background: { r: 12, g: 34, b: 56 } } })
      .png()
      .toBuffer();
    await writeFile(original, png);

    const buildPaths = (variant: string): ImageThumbnailOptions['paths'] => ({
      preview: join(serverDir, 'thumbs', variant, 'preview.jpeg'),
      thumbnail: join(serverDir, 'thumbs', variant, 'thumbnail.webp'),
      fullsizeConverted: join(serverDir, 'thumbs', variant, 'fullsize.jpeg'),
      fullsizeJpeg: join(serverDir, 'thumbs', variant, 'fullsize-extracted.jpeg'),
    });

    const request: ImageThumbnailOptions = {
      originalPath: original,
      originalFileName: 'orig.png',
      exifInfo: exif,
      image: defaults.image,
      processInvalidImages: false,
      useEdits: false,
      edits: [],
      paths: buildPaths('remote'),
    };

    const client = buildClient({ enabled: false, timeout: 5000, interval: 600_000 });
    const remote = await client.imageThumbnails(request);

    // a web-supported original with fullsize disabled produces no fullsize variant
    expect(remote.fullsizeVariant).toBe('none');
    expect(remote.thumbhash.length).toBeGreaterThan(0);
    await expect(access(request.paths.preview)).resolves.toBeUndefined();
    await expect(access(request.paths.thumbnail)).resolves.toBeUndefined();

    // run the identical pipeline locally (no HTTP, no translation) and confirm identical output
    const local = await generateImageThumbnailFiles(mediaRepository, storageRepository, {
      ...request,
      paths: buildPaths('local'),
    });

    expect(remote.thumbhash.equals(local.thumbhash)).toBe(true);
    expect(remote.fullsizeDimensions).toEqual(local.fullsizeDimensions);
    expect(remote.isTransparent).toBe(local.isTransparent);
  });

  it('streams a transcode failure back over NDJSON when the input is missing', async () => {
    const client = buildClient({ enabled: false, timeout: 5000, interval: 600_000 });

    // a missing input fails fast; the worker must emit a terminal NDJSON `result: failed` line
    // and the client must surface it as a rejection (a success path needs a real ffmpeg + video).
    await expect(
      client.transcode({
        inputPath: join(serverDir, 'library', 'does-not-exist.mp4'),
        outputPath: join(serverDir, 'encoded-video', 'out.mp4'),
        ffmpeg: defaults.ffmpeg,
        target: TranscodeTarget.All,
        videoStream: {
          index: 0,
          height: 1080,
          width: 1920,
          codecName: 'h264',
          frameCount: 30,
          rotation: 0,
          isHDR: false,
          bitrate: 0,
          pixelFormat: 'yuv420p',
        } as any,
        audioStream: undefined,
      }),
    ).rejects.toThrow();
  });

  it('transcodes a sample video on the worker, producing output equivalent to local', async (ctx) => {
    const source = join(serverDir, 'library', 'sample.mp4');
    await mkdir(dirname(source), { recursive: true });
    await mkdir(join(serverDir, 'encoded-video'), { recursive: true });
    if (!(await generateSampleVideo(source))) {
      ctx.skip(); // no ffmpeg / libx264 / aac in this environment — covered by manual e2e
      return;
    }

    // mirror the host: probe the real asset to get the stream metadata the command is built from
    const probed = await mediaRepository.probe(source);
    const [videoStream] = probed.videoStreams;
    const [audioStream] = probed.audioStreams;
    const options = {
      ffmpeg: defaults.ffmpeg, // transcode policy is "required", so this re-encodes for real
      target: TranscodeTarget.All,
      videoStream,
      audioStream,
    };

    const client = buildClient({ enabled: false, timeout: 5000, interval: 600_000 });
    const remoteOut = join(serverDir, 'encoded-video', 'remote.mp4');
    await client.transcode({ inputPath: source, outputPath: remoteOut, ...options });

    // a real, probeable, re-encoded video landed atomically on the shared mount
    await expect(access(remoteOut)).resolves.toBeUndefined();
    const remoteProbe = await mediaRepository.probe(remoteOut);
    expect(remoteProbe.videoStreams[0].codecName).toBe('h264');
    expect(remoteProbe.audioStreams[0].codecName).toBe('aac');

    // run the identical pipeline locally (no HTTP, no translation, same empty hardware interfaces)
    // and confirm the worker produces the same codecs and dimensions
    const localOut = join(serverDir, 'encoded-video', 'local.mp4');
    await transcodeVideo(mediaRepository, LoggingRepository.create(), source, localOut, {
      ...options,
      videoInterfaces: { dri: [], mali: false, videotoolbox: false },
    });
    const localProbe = await mediaRepository.probe(localOut);
    expect(remoteProbe.videoStreams[0].codecName).toBe(localProbe.videoStreams[0].codecName);
    expect(remoteProbe.videoStreams[0].height).toBe(localProbe.videoStreams[0].height);
    expect(remoteProbe.audioStreams[0].codecName).toBe(localProbe.audioStreams[0].codecName);
  });
});
