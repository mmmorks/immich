import { CanActivate, ExecutionContext, Injectable, UnauthorizedException } from '@nestjs/common';
import { Request } from 'express';
import { ConfigRepository } from 'src/repositories/config.repository';
import { LoggingRepository } from 'src/repositories/logging.repository';

const HEADER = 'x-immich-media-key';

/**
 * Optional shared-secret guard for the media worker. When `IMMICH_MEDIA_WORKER_KEY` is set,
 * every request must carry a matching `x-immich-media-key` header; otherwise the worker trusts
 * its network (the same posture as the ML service).
 */
@Injectable()
export class MediaWorkerAuthGuard implements CanActivate {
  private readonly key?: string;

  constructor(configRepository: ConfigRepository, private logger: LoggingRepository) {
    this.logger.setContext(MediaWorkerAuthGuard.name);
    this.key = configRepository.getEnv().mediaWorker.key;
    if (!this.key) {
      this.logger.warn('IMMICH_MEDIA_WORKER_KEY is not set; the media worker trusts all callers on its network.');
    }
  }

  canActivate(context: ExecutionContext): boolean {
    if (!this.key) {
      return true;
    }

    const request = context.switchToHttp().getRequest<Request>();
    if (request.headers[HEADER] !== this.key) {
      throw new UnauthorizedException('Invalid media worker key');
    }

    return true;
  }
}
