import { mkdtempSync, readdirSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { StorageCore } from 'src/cores/storage.core';
import { TranscodeTarget } from 'src/enum';
import { ConfigRepository } from 'src/repositories/config.repository';
import { LoggingRepository } from 'src/repositories/logging.repository';
import { MediaProcessingRepository } from 'src/repositories/media-processing.repository';
import { TranscodeRequest } from 'src/dtos/media-worker.dto';
import { newConfigRepositoryMock } from 'test/repositories/config.repository.mock';
import { automock } from 'test/utils';
import { Mocked } from 'vitest';

const ENABLED = {
  enabled: true,
  urls: ['http://worker:3004'],
  availabilityChecks: { enabled: true, timeout: 2000, interval: 30_000 },
};

const ndjson = (...lines: object[]) =>
  new Response(lines.map((l) => JSON.stringify(l)).join('\n') + '\n', { status: 200 });

const transcodeRequest = (): TranscodeRequest => ({
  inputPath: '/media/library/in.mp4',
  outputPath: '/media/encoded-video/out.mp4',
  ffmpeg: {} as any,
  target: TranscodeTarget.All,
  videoStream: {} as any,
  audioStream: undefined,
});

describe(MediaProcessingRepository.name, () => {
  let sut: MediaProcessingRepository;
  let configMock: Mocked<ConfigRepository>;
  let fetchMock: ReturnType<typeof vitest.fn>;
  let mediaDir: string;

  beforeEach(() => {
    configMock = newConfigRepositoryMock() as Mocked<ConfigRepository>;
    // eslint-disable-next-line no-sparse-arrays
    const logger = automock(LoggingRepository, { args: [, { getEnv: () => ({}) }], strict: false });
    sut = new MediaProcessingRepository(configMock, logger);

    mediaDir = mkdtempSync(join(tmpdir(), 'immich-media-probe-'));
    StorageCore.setMediaLocation(mediaDir);

    fetchMock = vitest.fn();
    vitest.stubGlobal('fetch', fetchMock);
  });

  afterEach(async () => {
    sut.teardown();
    vitest.unstubAllGlobals();
    await rm(mediaDir, { recursive: true, force: true });
  });

  describe('isEnabled / hasHealthyWorker', () => {
    it('is disabled without config', () => {
      expect(sut.isEnabled()).toBe(false);
      expect(sut.hasHealthyWorker()).toBe(false);
    });

    it('is disabled when enabled but no urls', () => {
      sut.setup({ ...ENABLED, urls: [] });
      expect(sut.isEnabled()).toBe(false);
    });

    it('is enabled with urls but has no healthy worker until a check passes', () => {
      // prevent the interval/tick from firing real checks
      sut.setup({ ...ENABLED, availabilityChecks: { ...ENABLED.availabilityChecks, enabled: false } });
      expect(sut.isEnabled()).toBe(true);
    });
  });

  describe('availability (health round-trip)', () => {
    beforeEach(() => {
      sut.setup({ ...ENABLED, availabilityChecks: { ...ENABLED.availabilityChecks, enabled: false } });
    });

    it('marks the worker healthy when read and write checks pass', async () => {
      fetchMock.mockResolvedValue(
        Response.json({ healthy: true, checks: { read: true, write: true } }, { status: 200 }),
      );

      await sut['check']('http://worker:3004');

      expect(sut['healthyMap']['http://worker:3004']).toBe(true);
      // re-enable gating to assert hasHealthyWorker sees it
      sut['_config']!.availabilityChecks.enabled = true;
      expect(sut.hasHealthyWorker()).toBe(true);
    });

    it('marks the worker unhealthy when the token mismatches (read check fails)', async () => {
      fetchMock.mockResolvedValue(
        Response.json({ healthy: false, checks: { read: false, write: true } }, { status: 200 }),
      );

      await sut['check']('http://worker:3004');

      expect(sut['healthyMap']['http://worker:3004']).toBe(false);
    });

    it('marks the worker unhealthy when the mount is read-only (write check fails)', async () => {
      fetchMock.mockResolvedValue(
        Response.json({ healthy: false, checks: { read: true, write: false } }, { status: 200 }),
      );

      await sut['check']('http://worker:3004');

      expect(sut['healthyMap']['http://worker:3004']).toBe(false);
    });

    it('marks the worker unhealthy when unreachable', async () => {
      fetchMock.mockRejectedValue(new Error('ECONNREFUSED'));

      await sut['check']('http://worker:3004');

      expect(sut['healthyMap']['http://worker:3004']).toBe(false);
    });

    it('uses a unique probe file + token per check so concurrent clients never clobber', async () => {
      fetchMock.mockResolvedValue(
        Response.json({ healthy: true, checks: { read: true, write: true } }, { status: 200 }),
      );

      await sut['check']('http://worker:3004');
      await sut['check']('http://worker:3004');

      const bodies = fetchMock.mock.calls.map((call) => JSON.parse((call[1] as RequestInit).body as string));
      expect(bodies[0].probePath).not.toBe(bodies[1].probePath);
      expect(bodies[0].token).not.toBe(bodies[1].token);
      // and nothing is left behind on disk
      expect(readdirSync(join(mediaDir, 'thumbs'))).toEqual([]);
    });
  });

  describe('transcode', () => {
    beforeEach(() => {
      sut.setup({ ...ENABLED, availabilityChecks: { ...ENABLED.availabilityChecks, enabled: false } });
    });

    it('resolves when the worker streams a success result', async () => {
      fetchMock.mockResolvedValue(ndjson({ type: 'heartbeat' }, { type: 'result', status: 'success' }));

      await expect(sut.transcode(transcodeRequest())).resolves.toBeUndefined();
      expect(fetchMock).toHaveBeenCalledTimes(1);
    });

    it('rejects when the worker streams a failure result', async () => {
      fetchMock.mockResolvedValue(ndjson({ type: 'result', status: 'failed', error: 'boom' }));

      await expect(sut.transcode(transcodeRequest())).rejects.toThrow(/failed for all URLs/);
    });

    it('rejects when the stream ends without a terminal result', async () => {
      fetchMock.mockResolvedValue(ndjson({ type: 'heartbeat' }));

      await expect(sut.transcode(transcodeRequest())).rejects.toThrow(/failed for all URLs/);
    });

    it('decodes the thumbhash returned by videoThumbnails', async () => {
      const thumbhash = Buffer.from([9, 8, 7]);
      fetchMock.mockResolvedValue(Response.json({ thumbhash: thumbhash.toString('base64') }, { status: 200 }));

      await expect(
        sut.videoThumbnails({
          inputPath: '/media/library/in.mp4',
          preview: { path: '/media/thumbs/p.webp', command: {} as any },
          thumbnail: { path: '/media/thumbs/t.webp', command: {} as any },
          thumbhash: { colorspace: 'p3', processInvalidImages: false },
        }),
      ).resolves.toEqual(thumbhash);
    });

    it('decodes the thumbhash returned by imageThumbnails', async () => {
      const thumbhash = Buffer.from([5, 5, 5]);
      fetchMock.mockResolvedValue(
        Response.json(
          {
            thumbhash: thumbhash.toString('base64'),
            fullsizeDimensions: { width: 1, height: 2 },
            isTransparent: true,
            fullsizeVariant: 'jpeg',
          },
          { status: 200 },
        ),
      );

      await expect(
        sut.imageThumbnails({
          originalPath: '/media/orig.dng',
          originalFileName: 'orig.dng',
          exifInfo: {} as any,
          image: {} as any,
          processInvalidImages: false,
          useEdits: false,
          edits: [],
          paths: { preview: 'p', thumbnail: 't', fullsizeConverted: 'fc', fullsizeJpeg: 'fj' },
        }),
      ).resolves.toEqual({
        thumbhash,
        fullsizeDimensions: { width: 1, height: 2 },
        isTransparent: true,
        fullsizeVariant: 'jpeg',
      });
    });

    it('tries the next worker when one fails', async () => {
      sut.setup({
        ...ENABLED,
        urls: ['http://a:3004', 'http://b:3004'],
        availabilityChecks: { ...ENABLED.availabilityChecks, enabled: false },
      });
      fetchMock
        .mockResolvedValueOnce(new Response('nope', { status: 500 }))
        .mockResolvedValueOnce(ndjson({ type: 'result', status: 'success' }));

      await expect(sut.transcode(transcodeRequest())).resolves.toBeUndefined();
      expect(fetchMock).toHaveBeenCalledTimes(2);
    });
  });
});
