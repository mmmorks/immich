import { dirname } from 'node:path';
import { SystemConfig } from 'src/config';
import { Exif } from 'src/database';
import { AssetEditActionItem } from 'src/dtos/editing.dto';
import { Colorspace, RawExtractedFormat } from 'src/enum';
import type { MediaRepository } from 'src/repositories/media.repository';
import type { StorageRepository } from 'src/repositories/storage.repository';
import { ImageDimensions } from 'src/types';
import { mimeTypes } from 'src/utils/mime-types';
import { getOutputDimensions } from 'src/utils/transform';

export type FullsizeVariant = 'none' | 'converted' | 'jpeg';

/** The subset of EXIF metadata the image pipeline needs; supplied by the host (it reads the DB). */
export type ImageThumbnailExif = Pick<
  Exif,
  'colorspace' | 'profileDescription' | 'bitsPerSample' | 'orientation' | 'projectionType'
>;

/** Output paths (in the host's path space) for every file the pipeline might produce. */
export interface ImageThumbnailPaths {
  preview: string;
  thumbnail: string;
  fullsizeConverted: string;
  fullsizeJpeg: string;
}

export interface ImageThumbnailOptions {
  originalPath: string;
  originalFileName: string;
  exifInfo: ImageThumbnailExif;
  image: SystemConfig['image'];
  processInvalidImages: boolean;
  useEdits: boolean;
  edits: AssetEditActionItem[];
  paths: ImageThumbnailPaths;
}

export interface ImageThumbnailResult {
  thumbhash: Buffer;
  fullsizeDimensions: ImageDimensions;
  isTransparent: boolean;
  /** Which fullsize file (if any) was produced, so the host can build the matching DB record. */
  fullsizeVariant: FullsizeVariant;
}

const isSRGB = ({ colorspace, profileDescription, bitsPerSample }: ImageThumbnailExif): boolean => {
  if (colorspace || profileDescription) {
    return [colorspace, profileDescription].some((s) => s?.toLowerCase().includes('srgb'));
  } else if (bitsPerSample) {
    return bitsPerSample === 8;
  }
  return true;
};

const shouldUseExtractedImage = async (mediaRepository: MediaRepository, buffer: Buffer, targetSize: number) => {
  const { width, height } = await mediaRepository.getImageMetadata(buffer);
  return Math.min(width, height) >= targetSize;
};

/**
 * Generate an image's preview, thumbnail, optional fullsize and its thumbhash from the original
 * file, writing every output by path. Shared by the local microservices worker and the remote
 * media worker so output is identical. The caller supplies all candidate output paths; this
 * returns which fullsize variant (if any) it produced plus the runtime-determined transparency,
 * so the caller can build the matching database records.
 */
export const generateImageThumbnailFiles = async (
  mediaRepository: MediaRepository,
  storageRepository: StorageRepository,
  options: ImageThumbnailOptions,
): Promise<ImageThumbnailResult> => {
  const { originalPath, originalFileName, exifInfo, image, processInvalidImages, useEdits, edits, paths } = options;

  // --- extract embedded preview (RAW) and decide on fullsize generation ---
  const extractEmbedded = image.extractEmbedded && mimeTypes.isRaw(originalFileName);
  let extracted = extractEmbedded ? await mediaRepository.extract(originalPath) : null;
  if (extracted && !(await shouldUseExtractedImage(mediaRepository, extracted.buffer, image.preview.size))) {
    extracted = null;
  }

  const generateFullsize =
    ((image.fullsize.enabled || exifInfo.projectionType === 'EQUIRECTANGULAR') &&
      !mimeTypes.isWebSupportedImage(originalPath)) ||
    useEdits;
  // the leading space makes `extname` treat ".jpeg" as the extension rather than a dotfile name
  const convertFullsize = generateFullsize && (!extracted || !mimeTypes.isWebSupportedImage(` .${extracted.format}`));

  // --- decode once into a raw buffer reused for every output ---
  const colorspace = isSRGB(exifInfo) ? Colorspace.Srgb : image.colorspace;
  // only pass orientation for extracted images, which lack EXIF orientation; otherwise sharp double-rotates
  const orientation = extracted && exifInfo.orientation ? Number(exifInfo.orientation) : undefined;
  const { data, info } = await mediaRepository.decodeImage(extracted ? extracted.buffer : originalPath, {
    colorspace,
    processInvalidImages,
    size: convertFullsize ? undefined : image.preview.size,
    orientation,
  });

  let isTransparent = false;
  if (!extracted && mimeTypes.canBeTransparent(originalPath)) {
    ({ isTransparent } = await mediaRepository.getImageMetadata(originalPath));
  }

  storageRepository.mkdirSync(dirname(paths.preview));

  const baseOptions = { colorspace, processInvalidImages: false, raw: info, edits: useEdits ? edits : [] };
  const promises = [
    mediaRepository.generateThumbhash(data, baseOptions),
    mediaRepository.generateThumbnail(data, { ...image.thumbnail, ...baseOptions, format: image.thumbnail.format }, paths.thumbnail),
    mediaRepository.generateThumbnail(data, { ...image.preview, ...baseOptions, format: image.preview.format }, paths.preview),
  ];

  let fullsizeVariant: FullsizeVariant = 'none';
  let fullsizePath: string | undefined;
  if (convertFullsize) {
    fullsizeVariant = 'converted';
    fullsizePath = paths.fullsizeConverted;
    promises.push(
      mediaRepository.generateThumbnail(
        data,
        { ...baseOptions, format: image.fullsize.format, quality: image.fullsize.quality, progressive: image.fullsize.progressive },
        fullsizePath,
      ),
    );
  } else if (generateFullsize && extracted && extracted.format === RawExtractedFormat.Jpeg) {
    fullsizeVariant = 'jpeg';
    fullsizePath = paths.fullsizeJpeg;
    storageRepository.mkdirSync(dirname(fullsizePath));
    // write the embedded JPEG straight to disk with essential EXIF data
    await storageRepository.createOrOverwriteFile(fullsizePath, extracted.buffer);
    await mediaRepository.writeExif(
      { orientation: exifInfo.orientation, colorspace: exifInfo.colorspace },
      fullsizePath,
    );
  }

  const outputs = await Promise.all(promises);

  if (exifInfo.projectionType === 'EQUIRECTANGULAR') {
    await Promise.all([
      mediaRepository.copyTagGroup('XMP-GPano', originalPath, paths.preview),
      fullsizePath ? mediaRepository.copyTagGroup('XMP-GPano', originalPath, fullsizePath) : Promise.resolve(),
    ]);
  }

  const decodedDimensions = { width: info.width, height: info.height };
  return {
    thumbhash: outputs[0] as Buffer,
    fullsizeDimensions: useEdits ? getOutputDimensions(edits, decodedDimensions) : decodedDimensions,
    isTransparent,
    fullsizeVariant,
  };
};
