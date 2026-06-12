import { ConfigRepository } from 'src/repositories/config.repository';
import { LoggingRepository } from 'src/repositories/logging.repository';
import { PathTranslator } from 'src/repositories/path-translator';
import { mockEnvData, newConfigRepositoryMock } from 'test/repositories/config.repository.mock';
import { automock } from 'test/utils';
import { Mocked } from 'vitest';

const buildSut = (pathMap?: string) => {
  const configMock = newConfigRepositoryMock() as Mocked<ConfigRepository>;
  configMock.getEnv.mockReturnValue(mockEnvData({ mediaWorker: { port: 3004, pathMap } }));
  // eslint-disable-next-line no-sparse-arrays
  const logger = automock(LoggingRepository, { args: [, { getEnv: () => ({}) }], strict: false });
  return { sut: new PathTranslator(configMock, logger), logger };
};

describe(PathTranslator.name, () => {
  describe('with no path map configured', () => {
    it('returns paths unchanged and never warns', () => {
      const { sut, logger } = buildSut();
      expect(sut.translate('/usr/src/app/upload/library/x.jpg')).toBe('/usr/src/app/upload/library/x.jpg');
      expect(logger.warn).not.toHaveBeenCalled();
    });
  });

  describe('with a single mapping', () => {
    it('rewrites a matching prefix', () => {
      const { sut } = buildSut('/usr/src/app/upload:/mnt/immich/upload');
      expect(sut.translate('/usr/src/app/upload/library/x.jpg')).toBe('/mnt/immich/upload/library/x.jpg');
    });

    it('rewrites an exact directory match', () => {
      const { sut } = buildSut('/usr/src/app/upload:/mnt/immich/upload');
      expect(sut.translate('/usr/src/app/upload')).toBe('/mnt/immich/upload');
    });

    it('tolerates trailing slashes in the mapping', () => {
      const { sut } = buildSut('/usr/src/app/upload/:/mnt/immich/upload/');
      expect(sut.translate('/usr/src/app/upload/library/x.jpg')).toBe('/mnt/immich/upload/library/x.jpg');
    });

    it('does not match on a partial path segment', () => {
      const { sut } = buildSut('/data/upload:/mnt/upload');
      // "/data/upload-other" must NOT be rewritten to "/mnt/upload-other"
      expect(sut.translate('/data/upload-other/x.jpg')).toBe('/data/upload-other/x.jpg');
    });
  });

  describe('with multiple mappings', () => {
    it('prefers the longest matching prefix', () => {
      const { sut } = buildSut('/data:/a,/data/external:/b');
      expect(sut.translate('/data/external/photos/x.jpg')).toBe('/b/photos/x.jpg');
      expect(sut.translate('/data/upload/x.jpg')).toBe('/a/upload/x.jpg');
    });

    it('applies read and write paths with the same mapping (symmetry)', () => {
      const { sut } = buildSut('/usr/src/app/upload:/mnt/immich/upload');
      const input = sut.translate('/usr/src/app/upload/library/orig.mp4');
      const output = sut.translate('/usr/src/app/upload/encoded-video/out.mp4');
      expect(input).toBe('/mnt/immich/upload/library/orig.mp4');
      expect(output).toBe('/mnt/immich/upload/encoded-video/out.mp4');
    });
  });

  describe('no-match behaviour when mappings are configured', () => {
    it('warns and passes through unchanged', () => {
      const { sut, logger } = buildSut('/usr/src/app/upload:/mnt/immich/upload');
      expect(sut.translate('/some/other/root/x.jpg')).toBe('/some/other/root/x.jpg');
      expect(logger.warn).toHaveBeenCalled();
    });
  });

  describe('invalid mappings', () => {
    it('ignores entries without a separator and warns', () => {
      const { sut, logger } = buildSut('not-a-mapping,/data/upload:/mnt/upload');
      expect(logger.warn).toHaveBeenCalled();
      expect(sut.translate('/data/upload/x.jpg')).toBe('/mnt/upload/x.jpg');
    });
  });
});
