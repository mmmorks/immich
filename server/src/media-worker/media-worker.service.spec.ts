import { access, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { TranscodeTarget } from 'src/enum';
import { MediaWorkerService } from 'src/media-worker/media-worker.service';
import { ConfigRepository } from 'src/repositories/config.repository';
import { LoggingRepository } from 'src/repositories/logging.repository';
import { MediaRepository } from 'src/repositories/media.repository';
import { PathTranslator } from 'src/repositories/path-translator';
import { StorageRepository } from 'src/repositories/storage.repository';
import { newConfigRepositoryMock } from 'test/repositories/config.repository.mock';
import { newMediaRepositoryMock } from 'test/repositories/media.repository.mock';
import { newStorageRepositoryMock } from 'test/repositories/storage.repository.mock';
import { automock } from 'test/utils';
import { Mocked } from 'vitest';
import { generateImageThumbnailFiles } from 'src/utils/image-processing';
import { generateVideoThumbnailFiles, transcodeVideo } from 'src/utils/media';

// Isolate the worker's orchestration (path translation, temp file, atomic rename, cleanup) from
// the ffmpeg/sharp processing, which is covered via the shared helpers' own callers.
vitest.mock('src/utils/media', async (importOriginal) => ({
  ...(await importOriginal<typeof import('src/utils/media')>()),
  transcodeVideo: vitest.fn(),
  generateVideoThumbnailFiles: vitest.fn(),
}));
vitest.mock('src/utils/image-processing', async (importOriginal) => ({
  ...(await importOriginal<typeof import('src/utils/image-processing')>()),
  generateImageThumbnailFiles: vitest.fn(),
}));

const transcodeVideoMock = vitest.mocked(transcodeVideo);
const generateVideoThumbnailFilesMock = vitest.mocked(generateVideoThumbnailFiles);
const generateImageThumbnailFilesMock = vitest.mocked(generateImageThumbnailFiles);

const buildRequest = (dir: string, output: string) => ({
  inputPath: join(dir, 'in.mp4'),
  outputPath: output,
  ffmpeg: { accel: 'disabled' } as any,
  target: TranscodeTarget.All,
  videoStream: {} as any,
  audioStream: undefined,
});

describe(MediaWorkerService.name, () => {
  let sut: MediaWorkerService;
  let mediaMock: Mocked<MediaRepository>;
  let storageMock: Mocked<StorageRepository>;
  let dir: string;

  beforeEach(async () => {
    // eslint-disable-next-line no-sparse-arrays
    const logger = automock(LoggingRepository, { args: [, { getEnv: () => ({}) }], strict: false });
    const configMock = newConfigRepositoryMock() as Mocked<ConfigRepository>;
    const pathTranslator = new PathTranslator(configMock, logger); // no map -> passthrough
    mediaMock = newMediaRepositoryMock() as Mocked<MediaRepository>;
    storageMock = newStorageRepositoryMock() as Mocked<StorageRepository>;
    // no transcoding hardware in tests
    storageMock.readdir.mockRejectedValue(new Error('no /dev/dri'));
    storageMock.stat.mockRejectedValue(new Error('no mali'));

    sut = new MediaWorkerService(logger, mediaMock, storageMock, pathTranslator);
    dir = await mkdtemp(join(tmpdir(), 'immich-media-worker-'));
  });

  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  describe('health', () => {
    it('passes read and write checks when the probe token matches and the output roots are writable', async () => {
      const probePath = join(dir, 'thumbs', 'probe');
      await mkdir(join(dir, 'thumbs'), { recursive: true });
      await writeFile(probePath, 'tok-123');

      const result = await sut.health({
        probePath,
        token: 'tok-123',
        writeDirs: [join(dir, 'thumbs'), join(dir, 'encoded-video')],
      });

      expect(result).toEqual({ healthy: true, checks: { read: true, write: true, translatedPath: probePath } });
    });

    it('fails the read check when the token does not match (wrong translation/mount)', async () => {
      const probePath = join(dir, 'thumbs', 'probe');
      await mkdir(join(dir, 'thumbs'), { recursive: true });
      await writeFile(probePath, 'tok-123');

      const result = await sut.health({ probePath, token: 'different', writeDirs: [join(dir, 'thumbs')] });

      expect(result.healthy).toBe(false);
      expect(result.checks.read).toBe(false);
      expect(result.checks.write).toBe(true);
    });

    it('fails the read check when the probe file is missing', async () => {
      const result = await sut.health({ probePath: join(dir, 'missing'), token: 'tok', writeDirs: [dir] });

      expect(result.checks.read).toBe(false);
    });

    it('fails the write check when a managed output root is read-only', async () => {
      const probePath = join(dir, 'thumbs', 'probe');
      await mkdir(join(dir, 'thumbs'), { recursive: true });
      await writeFile(probePath, 'tok-123');
      // a path that cannot be created (a file stands where a directory is expected)
      const blocker = join(dir, 'blocker');
      await writeFile(blocker, 'x');

      const result = await sut.health({
        probePath,
        token: 'tok-123',
        writeDirs: [join(dir, 'thumbs'), join(blocker, 'encoded-video')],
      });

      expect(result.checks.read).toBe(true);
      expect(result.checks.write).toBe(false);
      expect(result.healthy).toBe(false);
    });
  });

  describe('transcode', () => {
    it('writes to a temp file then renames it into place', async () => {
      const output = join(dir, 'nested', 'out.mp4');
      let tempPath = '';
      transcodeVideoMock.mockImplementation(async (_repo, _logger, _input, temp) => {
        tempPath = temp as string;
        await writeFile(temp as string, 'encoded');
      });

      await sut.transcode(buildRequest(dir, output));

      expect(await readFile(output, 'utf8')).toBe('encoded');
      expect(tempPath).not.toBe(output);
      // the temp file must not linger
      await expect(access(tempPath)).rejects.toThrow();
    });

    it('cleans up the temp file and rethrows when transcoding fails', async () => {
      const output = join(dir, 'out.mp4');
      let tempPath = '';
      transcodeVideoMock.mockImplementation(async (_repo, _logger, _input, temp) => {
        tempPath = temp as string;
        await writeFile(temp as string, 'partial');
        throw new Error('ffmpeg exploded');
      });

      await expect(sut.transcode(buildRequest(dir, output))).rejects.toThrow('ffmpeg exploded');
      await expect(access(tempPath)).rejects.toThrow();
      await expect(access(output)).rejects.toThrow();
    });
  });

  describe('videoThumbnails', () => {
    it('returns the thumbhash base64-encoded after generating preview + thumbnail', async () => {
      generateVideoThumbnailFilesMock.mockResolvedValue(Buffer.from([1, 2, 3]));

      const result = await sut.videoThumbnails({
        inputPath: join(dir, 'in.mp4'),
        preview: { path: join(dir, 'thumbs', 'preview.webp'), command: {} as any },
        thumbnail: { path: join(dir, 'thumbs', 'thumb.webp'), command: {} as any },
        thumbhash: { colorspace: 'p3', processInvalidImages: false },
      });

      expect(result).toEqual({ thumbhash: Buffer.from([1, 2, 3]).toString('base64') });
      // output folders were created
      await expect(access(join(dir, 'thumbs'))).resolves.toBeUndefined();
    });
  });

  describe('imageThumbnails', () => {
    it('translates paths, runs the pipeline, and base64-encodes the thumbhash', async () => {
      generateImageThumbnailFilesMock.mockResolvedValue({
        thumbhash: Buffer.from([4, 5, 6]),
        fullsizeDimensions: { width: 10, height: 20 },
        isTransparent: true,
        fullsizeVariant: 'converted',
      });

      const result = await sut.imageThumbnails({
        originalPath: '/srv/orig.dng',
        originalFileName: 'orig.dng',
        exifInfo: {} as any,
        image: {} as any,
        processInvalidImages: false,
        useEdits: false,
        edits: [],
        paths: {
          preview: '/srv/thumbs/p.webp',
          thumbnail: '/srv/thumbs/t.webp',
          fullsizeConverted: '/srv/thumbs/f.webp',
          fullsizeJpeg: '/srv/thumbs/f.jpeg',
        },
      });

      expect(result).toEqual({
        thumbhash: Buffer.from([4, 5, 6]).toString('base64'),
        fullsizeDimensions: { width: 10, height: 20 },
        isTransparent: true,
        fullsizeVariant: 'converted',
      });
      // with no path map the helper receives the original (passthrough) paths
      expect(generateImageThumbnailFilesMock).toHaveBeenCalledWith(
        mediaMock,
        storageMock,
        expect.objectContaining({ originalPath: '/srv/orig.dng', originalFileName: 'orig.dng' }),
      );
    });
  });
});
