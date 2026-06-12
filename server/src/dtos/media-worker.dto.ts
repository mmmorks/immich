import { SystemConfigFFmpegDto } from 'src/dtos/system-config.dto';
import { TranscodeTarget } from 'src/enum';
import { AudioStreamInfo, GenerateThumbhashOptions, ImageDimensions, TranscodeCommand, VideoStreamInfo } from 'src/types';
import { FullsizeVariant } from 'src/utils/image-processing';

/**
 * Wire types shared between the host-side {@link MediaProcessingRepository} client and the
 * remote media worker's controller. The host computes everything that needs the database
 * (paths, config, stream metadata); the worker only executes the processing.
 */

export interface MediaHealthRequest {
  /** Probe file path in the *server's* path space (translated by the worker before reading). */
  probePath: string;
  /** Token the server wrote into the probe file; the worker must read it back to match. */
  token: string;
  /**
   * Managed output roots (server path space) the worker must be able to write to — i.e. the
   * thumbnail and encoded-video folders. Each is checked independently so a split mount where,
   * say, only one of them is writable is detected. The originals/library folder is not probed:
   * it only needs to be readable, and a bad mapping there surfaces at job time as a fallback.
   */
  writeDirs: string[];
}

export interface MediaHealthChecks {
  read: boolean;
  write: boolean;
  translatedPath?: string;
}

export interface MediaHealthResponse {
  healthy: boolean;
  checks: MediaHealthChecks;
}

export interface TranscodeRequest {
  inputPath: string;
  outputPath: string;
  ffmpeg: SystemConfigFFmpegDto;
  target: TranscodeTarget;
  videoStream: VideoStreamInfo;
  audioStream?: AudioStreamInfo;
}

/** A single newline-delimited event in the worker's NDJSON transcode stream. */
export type WorkerStreamEvent =
  | { type: 'progress'; percent?: number }
  | { type: 'heartbeat' }
  | { type: 'result'; status: 'success' | 'failed'; error?: string };

export interface VideoThumbnailRequest {
  inputPath: string;
  preview: { path: string; command: TranscodeCommand };
  thumbnail: { path: string; command: TranscodeCommand };
  thumbhash: GenerateThumbhashOptions;
}

export interface VideoThumbnailResponse {
  /** Base64-encoded thumbhash bytes. */
  thumbhash: string;
}

export interface ImageThumbnailResponse {
  /** Base64-encoded thumbhash bytes. */
  thumbhash: string;
  fullsizeDimensions: ImageDimensions;
  isTransparent: boolean;
  fullsizeVariant: FullsizeVariant;
}
