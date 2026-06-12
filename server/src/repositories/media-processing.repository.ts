import { Injectable } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import { mkdir, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { Duration } from 'luxon';
import { MediaOffloadConfig } from 'src/config';
import { StorageCore } from 'src/cores/storage.core';
import {
  ImageThumbnailResponse,
  MediaHealthResponse,
  TranscodeRequest,
  VideoThumbnailRequest,
  VideoThumbnailResponse,
  WorkerStreamEvent,
} from 'src/dtos/media-worker.dto';
import { StorageFolder } from 'src/enum';
import { ConfigRepository } from 'src/repositories/config.repository';
import { LoggingRepository } from 'src/repositories/logging.repository';
import { ImageThumbnailOptions, ImageThumbnailResult } from 'src/utils/image-processing';

// Live in the thumbs folder (a managed, read-write output root) rather than the media-location
// root, so the health check works even when only the output subfolders are on a shared RW mount.
// A unique suffix is appended per check so concurrent clients never share a probe file.
const PROBE_PREFIX = '.immich-media-worker-probe';

export type { TranscodeRequest, VideoThumbnailRequest } from 'src/dtos/media-worker.dto';

/**
 * HTTP client for the remote media worker(s). Mirrors {@link MachineLearningRepository}:
 * tracks health per-URL, periodically probes availability, and dispatches operations to
 * healthy workers (round-robin). Unlike the ML client, availability is a storage-aware
 * token round-trip that proves the worker's mount + path translation are correct, and
 * long-running transcodes are streamed as NDJSON so the connection survives minute-long
 * jobs.
 */
@Injectable()
export class MediaProcessingRepository {
  private healthyMap: Record<string, boolean> = {};
  private interval?: ReturnType<typeof setInterval>;
  private roundRobin = 0;
  private _config?: MediaOffloadConfig;

  private get config(): MediaOffloadConfig {
    if (!this._config) {
      throw new Error('Media processing repository has not been set up');
    }
    return this._config;
  }

  constructor(
    private configRepository: ConfigRepository,
    private logger: LoggingRepository,
  ) {
    this.logger.setContext(MediaProcessingRepository.name);
  }

  setup(config: MediaOffloadConfig) {
    this._config = config;
    this.teardown();

    for (const url of Object.keys(this.healthyMap)) {
      if (!config.urls.includes(url)) {
        delete this.healthyMap[url];
      }
    }

    if (!this.isEnabled() || !config.availabilityChecks.enabled) {
      return;
    }

    this.tick();
    this.interval = setInterval(
      () => this.tick(),
      Duration.fromObject({ milliseconds: config.availabilityChecks.interval }).as('milliseconds'),
    );
  }

  teardown() {
    if (this.interval) {
      clearInterval(this.interval);
      this.interval = undefined;
    }
  }

  /** Offload is active only when explicitly enabled and at least one worker URL is set. */
  isEnabled(): boolean {
    return !!this._config?.enabled && this._config.urls.length > 0;
  }

  /** True when at least one configured worker is currently healthy. */
  hasHealthyWorker(): boolean {
    return this.isEnabled() && this.config.urls.some((url) => this.isHealthy(url));
  }

  async transcode(request: TranscodeRequest): Promise<void> {
    await this.dispatch('media/transcode', (url) => this.streamTranscode(url, request));
  }

  async videoThumbnails(request: VideoThumbnailRequest): Promise<Buffer> {
    const response = await this.dispatch('media/thumbnails/video', (url) =>
      this.postJson<VideoThumbnailResponse>(url, 'media/thumbnails/video', request),
    );
    return Buffer.from(response.thumbhash, 'base64');
  }

  async imageThumbnails(request: ImageThumbnailOptions): Promise<ImageThumbnailResult> {
    const response = await this.dispatch('media/thumbnails/image', (url) =>
      this.postJson<ImageThumbnailResponse>(url, 'media/thumbnails/image', request),
    );
    return {
      thumbhash: Buffer.from(response.thumbhash, 'base64'),
      fullsizeDimensions: response.fullsizeDimensions,
      isTransparent: response.isTransparent,
      fullsizeVariant: response.fullsizeVariant,
    };
  }

  private async postJson<T>(url: string, path: string, request: object): Promise<T> {
    const response = await fetch(new URL(path, url), {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...this.authHeaders() },
      body: JSON.stringify(request),
    });

    if (!response.ok) {
      throw new Error(`unexpected status ${response.status}: ${response.statusText}`);
    }

    return response.json() as Promise<T>;
  }

  private async dispatch<T>(path: string, handler: (url: string) => Promise<T>): Promise<T> {
    for (const url of this.orderedUrls()) {
      try {
        const result = await handler(url);
        this.setHealthy(url, true);
        return result;
      } catch (error: Error | unknown) {
        this.logger.warn(
          `Media worker request to "${url}" (${path}) failed: ${error instanceof Error ? error.message : error}`,
        );
        this.setHealthy(url, false);
      }
    }

    throw new Error(`Media worker request '${path}' failed for all URLs`);
  }

  private async streamTranscode(url: string, request: TranscodeRequest): Promise<void> {
    const response = await fetch(new URL('media/transcode', url), {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...this.authHeaders() },
      body: JSON.stringify(request),
    });

    if (!response.ok || !response.body) {
      throw new Error(`unexpected status ${response.status}: ${response.statusText}`);
    }

    let terminal: Extract<WorkerStreamEvent, { type: 'result' }> | undefined;
    for await (const event of this.readNdjson(response.body)) {
      if (event.type === 'result') {
        terminal = event;
      }
    }

    if (!terminal) {
      throw new Error('transcode stream ended without a result');
    }
    if (terminal.status !== 'success') {
      throw new Error(terminal.error || 'transcode reported failure');
    }
  }

  private async *readNdjson(body: ReadableStream<Uint8Array>): AsyncGenerator<WorkerStreamEvent> {
    const decoder = new TextDecoder();
    let buffer = '';
    for await (const chunk of body) {
      buffer += decoder.decode(chunk, { stream: true });
      let newline = buffer.indexOf('\n');
      while (newline !== -1) {
        const line = buffer.slice(0, newline).trim();
        buffer = buffer.slice(newline + 1);
        if (line) {
          yield JSON.parse(line) as WorkerStreamEvent;
        }
        newline = buffer.indexOf('\n');
      }
    }

    const tail = buffer.trim();
    if (tail) {
      yield JSON.parse(tail) as WorkerStreamEvent;
    }
  }

  // --- availability ----------------------------------------------------------

  private tick() {
    for (const url of this.config.urls) {
      void this.check(url);
    }
  }

  private async check(url: string) {
    let healthy = false;
    // A freshly named probe file with a fresh token per check. A real server runs several
    // processes (api + microservices), each with its own client instance; a shared probe path
    // would let them clobber each other's token and flap the read check. The unique name also
    // proves freshness (a stale leftover file can't satisfy the round-trip).
    const token = randomUUID();
    const probePath = join(StorageCore.getBaseFolder(StorageFolder.Thumbnails), `${PROBE_PREFIX}-${randomUUID()}`);
    try {
      await mkdir(dirname(probePath), { recursive: true });
      await writeFile(probePath, token);

      const writeDirs = [
        StorageCore.getBaseFolder(StorageFolder.Thumbnails),
        StorageCore.getBaseFolder(StorageFolder.EncodedVideo),
      ];
      const response = await fetch(new URL('media/health', url), {
        method: 'POST',
        headers: { 'content-type': 'application/json', ...this.authHeaders() },
        body: JSON.stringify({ probePath, token, writeDirs }),
        signal: AbortSignal.timeout(this.config.availabilityChecks.timeout),
      });

      if (response.ok) {
        const body = (await response.json()) as MediaHealthResponse;
        healthy = body.healthy && body.checks.read && body.checks.write;
        if (!healthy) {
          this.logger.warn(
            `Media worker "${url}" is reachable but storage checks failed ` +
              `(read=${body.checks.read}, write=${body.checks.write}). Check the mount and IMMICH_MEDIA_WORKER_PATH_MAP.`,
          );
        }
      }
    } catch {
      // unreachable or timed out
    } finally {
      // the worker has already read the probe by the time the request resolves; clean it up
      await rm(probePath, { force: true }).catch(() => {});
    }

    this.setHealthy(url, healthy);
  }

  private orderedUrls(): string[] {
    const healthy = this.config.urls.filter((url) => this.isHealthy(url));
    const unhealthy = this.config.urls.filter((url) => !this.isHealthy(url));
    // round-robin across healthy workers so long transcodes spread across machines
    if (healthy.length > 1) {
      const offset = this.roundRobin++ % healthy.length;
      healthy.push(...healthy.splice(0, offset));
    }
    return [...healthy, ...unhealthy];
  }

  private authHeaders(): Record<string, string> {
    const { key } = this.configRepository.getEnv().mediaWorker;
    return key ? { 'x-immich-media-key': key } : {};
  }

  private setHealthy(url: string, healthy: boolean) {
    if (this.healthyMap[url] !== healthy) {
      this.logger.log(`Media worker became ${healthy ? 'healthy' : 'unhealthy'} (${url}).`);
    }
    this.healthyMap[url] = healthy;
  }

  private isHealthy(url: string) {
    if (!this.config.availabilityChecks.enabled) {
      return true;
    }
    return this.healthyMap[url];
  }
}
