import { NestFactory } from '@nestjs/core';
import { NestExpressApplication } from '@nestjs/platform-express';
import { isMainThread } from 'node:worker_threads';
import { MediaWorkerModule } from 'src/app.module';
import { serverVersion } from 'src/constants';
import { AppRepository } from 'src/repositories/app.repository';
import { ConfigRepository } from 'src/repositories/config.repository';
import { LoggingRepository } from 'src/repositories/logging.repository';
import { isStartUpError } from 'src/utils/misc';

export async function bootstrap() {
  const app = await NestFactory.create<NestExpressApplication>(MediaWorkerModule, { bufferLogs: true });
  const logger = await app.resolve(LoggingRepository);
  const configRepository = app.get(ConfigRepository);
  app.get(AppRepository).setCloseFn(() => app.close());

  const { environment, host, mediaWorker } = configRepository.getEnv();

  logger.setContext('Bootstrap');
  app.useLogger(logger);

  await (host ? app.listen(mediaWorker.port, host) : app.listen(mediaWorker.port));

  logger.log(`Immich Media Worker is running [v${serverVersion}] [${environment}] on port ${mediaWorker.port}`);
}

if (!isMainThread) {
  bootstrap().catch((error) => {
    if (!isStartUpError(error)) {
      console.error(error);
    }
    throw error;
  });
}
