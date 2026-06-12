import { Injectable } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { dirname, join, parse } from 'node:path';
import {
  ImageThumbnailResponse,
  MediaHealthRequest,
  MediaHealthResponse,
  TranscodeRequest,
  VideoThumbnailRequest,
  VideoThumbnailResponse,
} from 'src/dtos/media-worker.dto';
import { LoggingRepository } from 'src/repositories/logging.repository';
import { MediaRepository } from 'src/repositories/media.repository';
import { PathTranslator } from 'src/repositories/path-translator';
import { StorageRepository } from 'src/repositories/storage.repository';
import { VideoInterfaces } from 'src/types';
import { ImageThumbnailOptions, generateImageThumbnailFiles } from 'src/utils/image-processing';
import { detectVideoInterfaces, generateVideoThumbnailFiles, transcodeVideo } from 'src/utils/media';

/**
 * Runs the actual media processing on the remote worker. It reads inputs and writes outputs
 * by path on the shared mount (after {@link PathTranslator translation}), using the same
 * processing helpers as the local microservices worker so output is identical. It never
 * touches postgres or redis.
 */
@Injectable()
export class MediaWorkerService {
  private videoInterfaces?: VideoInterfaces;

  constructor(
    private logger: LoggingRepository,
    private mediaRepository: MediaRepository,
    private storageRepository: StorageRepository,
    private pathTranslator: PathTranslator,
  ) {
    this.logger.setContext(MediaWorkerService.name);
  }

  ping() {
    return { res: 'pong' };
  }

  /**
   * Prove the worker can see the same storage the server uses: read back the server's probe
   * token through path translation, and confirm the output root is writable.
   */
  async health({ probePath, token, writeDirs }: MediaHealthRequest): Promise<MediaHealthResponse> {
    const translatedPath = this.pathTranslator.translate(probePath);

    let read = false;
    try {
      read = (await readFile(translatedPath, 'utf8')) === token;
    } catch (error) {
      this.logger.warn(`Media health read check failed for "${translatedPath}": ${error}`);
    }

    // Every managed output root must be writable; a split mount where only some are read-write
    // (e.g. a read-only library next to read-write thumbs/encoded-video) is detected here.
    const writeResults = await Promise.all((writeDirs ?? []).map((dir) => this.canWrite(dir)));
    const write = writeResults.length > 0 && writeResults.every(Boolean);

    return { healthy: read && write, checks: { read, write, translatedPath } };
  }

  private async canWrite(dir: string): Promise<boolean> {
    const translated = this.pathTranslator.translate(dir);
    const probe = join(translated, `.write-check-${randomUUID()}`);
    try {
      await mkdir(translated, { recursive: true });
      await writeFile(probe, '');
      return true;
    } catch (error) {
      this.logger.warn(`Media health write check failed for "${translated}": ${error}`);
      return false;
    } finally {
      await rm(probe, { force: true }).catch(() => {});
    }
  }

  /** Transcode to a temp file then atomically rename, so a crash never leaves a partial output. */
  async transcode(request: TranscodeRequest): Promise<void> {
    const input = this.pathTranslator.translate(request.inputPath);
    const output = this.pathTranslator.translate(request.outputPath);
    await mkdir(dirname(output), { recursive: true });

    // Keep the output's extension on the temp file so ffmpeg can still infer the container muxer
    // from it; a bare ".tmp" suffix makes ffmpeg fail with "Unable to choose an output format".
    const { dir, name, ext } = parse(output);
    const temp = join(dir, `.${name}.${randomUUID()}.tmp${ext}`);
    try {
      await transcodeVideo(this.mediaRepository, this.logger, input, temp, {
        ffmpeg: request.ffmpeg,
        videoInterfaces: await this.getVideoInterfaces(),
        target: request.target,
        videoStream: request.videoStream,
        audioStream: request.audioStream,
      });
      await rename(temp, output);
    } catch (error) {
      await rm(temp, { force: true });
      throw error;
    }
  }

  /** Extract preview + thumbnail images from a video and return the thumbhash. */
  async videoThumbnails(request: VideoThumbnailRequest): Promise<VideoThumbnailResponse> {
    const input = this.pathTranslator.translate(request.inputPath);
    const preview = { ...request.preview, path: this.pathTranslator.translate(request.preview.path) };
    const thumbnail = { ...request.thumbnail, path: this.pathTranslator.translate(request.thumbnail.path) };
    await mkdir(dirname(preview.path), { recursive: true });
    await mkdir(dirname(thumbnail.path), { recursive: true });

    const thumbhash = await generateVideoThumbnailFiles(this.mediaRepository, {
      input,
      preview,
      thumbnail,
      thumbhash: request.thumbhash,
    });

    return { thumbhash: thumbhash.toString('base64') };
  }

  /** Generate an image's preview/thumbnail/fullsize and thumbhash; report which fullsize variant was written. */
  async imageThumbnails(request: ImageThumbnailOptions): Promise<ImageThumbnailResponse> {
    const translated: ImageThumbnailOptions = {
      ...request,
      originalPath: this.pathTranslator.translate(request.originalPath),
      paths: {
        preview: this.pathTranslator.translate(request.paths.preview),
        thumbnail: this.pathTranslator.translate(request.paths.thumbnail),
        fullsizeConverted: this.pathTranslator.translate(request.paths.fullsizeConverted),
        fullsizeJpeg: this.pathTranslator.translate(request.paths.fullsizeJpeg),
      },
    };

    const result = await generateImageThumbnailFiles(this.mediaRepository, this.storageRepository, translated);
    return {
      thumbhash: result.thumbhash.toString('base64'),
      fullsizeDimensions: result.fullsizeDimensions,
      isTransparent: result.isTransparent,
      fullsizeVariant: result.fullsizeVariant,
    };
  }

  private async getVideoInterfaces(): Promise<VideoInterfaces> {
    if (!this.videoInterfaces) {
      this.videoInterfaces = await detectVideoInterfaces(this.storageRepository, this.logger);
    }
    return this.videoInterfaces;
  }
}
