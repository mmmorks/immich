import { Body, Controller, Get, Post, Res } from '@nestjs/common';
import { Response } from 'express';
import {
  ImageThumbnailResponse,
  MediaHealthRequest,
  MediaHealthResponse,
  TranscodeRequest,
  VideoThumbnailRequest,
  VideoThumbnailResponse,
  WorkerStreamEvent,
} from 'src/dtos/media-worker.dto';
import { MediaWorkerService } from 'src/media-worker/media-worker.service';
import { ImageThumbnailOptions } from 'src/utils/image-processing';

/** Emit a heartbeat at least this often so long transcodes never hit a client/proxy idle timeout. */
const HEARTBEAT_INTERVAL = 10_000;

@Controller()
export class MediaWorkerController {
  constructor(private service: MediaWorkerService) {}

  @Get('ping')
  ping() {
    return this.service.ping();
  }

  @Post('media/health')
  health(@Body() dto: MediaHealthRequest): Promise<MediaHealthResponse> {
    return this.service.health(dto);
  }

  @Post('media/thumbnails/video')
  videoThumbnails(@Body() dto: VideoThumbnailRequest): Promise<VideoThumbnailResponse> {
    return this.service.videoThumbnails(dto);
  }

  @Post('media/thumbnails/image')
  imageThumbnails(@Body() dto: ImageThumbnailOptions): Promise<ImageThumbnailResponse> {
    return this.service.imageThumbnails(dto);
  }

  /**
   * Stream the transcode as NDJSON: a 200 is sent immediately, heartbeats keep the connection
   * alive, and the final line is a terminal result. A stream that closes without a result is
   * treated as a failure by the client.
   */
  @Post('media/transcode')
  async transcode(@Body() dto: TranscodeRequest, @Res() res: Response): Promise<void> {
    res.status(200).setHeader('content-type', 'application/x-ndjson');
    const write = (event: WorkerStreamEvent) => res.write(`${JSON.stringify(event)}\n`);

    const heartbeat = setInterval(() => write({ type: 'heartbeat' }), HEARTBEAT_INTERVAL);
    try {
      await this.service.transcode(dto);
      write({ type: 'result', status: 'success' });
    } catch (error: any) {
      write({ type: 'result', status: 'failed', error: error?.message ?? String(error) });
    } finally {
      clearInterval(heartbeat);
      res.end();
    }
  }
}
