import { Injectable } from '@nestjs/common';
import { ConfigRepository } from 'src/repositories/config.repository';
import { LoggingRepository } from 'src/repositories/logging.repository';

interface PathMapping {
  from: string;
  to: string;
}

/**
 * Translates paths from the main server's path space into the media worker's local
 * mount, using prefix mappings configured via `IMMICH_MEDIA_WORKER_PATH_MAP`
 * (`"from:to,from:to"`). Applied at the worker's edge to every path field — inputs and
 * outputs — before any filesystem access. Translation is entirely worker-local; the main
 * server never needs to know the worker's filesystem layout.
 */
@Injectable()
export class PathTranslator {
  private mappings: PathMapping[];

  constructor(configRepository: ConfigRepository, private logger: LoggingRepository) {
    this.logger.setContext(PathTranslator.name);
    this.mappings = this.parse(configRepository.getEnv().mediaWorker.pathMap);
    if (this.mappings.length > 0) {
      const summary = this.mappings.map(({ from, to }) => `${from} -> ${to}`).join(', ');
      this.logger.log(`Media worker path translation enabled: ${summary}`);
    }
  }

  /** Rewrite a server-space path into the worker's local path space. */
  translate(path: string): string {
    if (this.mappings.length === 0) {
      return path;
    }

    for (const { from, to } of this.mappings) {
      if (path === from || path.startsWith(`${from}/`)) {
        return to + path.slice(from.length);
      }
    }

    this.logger.warn(`No media worker path mapping matched "${path}"; using it unchanged`);
    return path;
  }

  private parse(raw?: string): PathMapping[] {
    if (!raw) {
      return [];
    }

    const mappings: PathMapping[] = [];
    for (const entry of raw.split(',')) {
      const trimmed = entry.trim();
      if (!trimmed) {
        continue;
      }

      const separator = trimmed.indexOf(':');
      if (separator === -1) {
        this.logger.warn(`Ignoring invalid media worker path mapping (expected "from:to"): "${trimmed}"`);
        continue;
      }

      const from = this.normalize(trimmed.slice(0, separator));
      const to = this.normalize(trimmed.slice(separator + 1));
      if (!from || !to) {
        this.logger.warn(`Ignoring invalid media worker path mapping (empty side): "${trimmed}"`);
        continue;
      }

      mappings.push({ from, to });
    }

    // longest prefix wins
    return mappings.toSorted((a, b) => b.from.length - a.from.length);
  }

  /** Trim surrounding whitespace and any trailing slashes so prefix matching is consistent. */
  private normalize(value: string): string {
    return value.trim().replace(/\/+$/, '');
  }
}
