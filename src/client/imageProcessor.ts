import { LIMITS, type SupportedImageMime } from '../shared/constants';
import { validateImageBinary } from '../worker/imageValidation';

export interface ProcessedImageBundle {
  readonly imageBlob: Blob;
  readonly imageMime: SupportedImageMime;
  readonly imageWidth: number;
  readonly imageHeight: number;
  readonly imageBytes: number;
  readonly thumbBlob: Blob;
  readonly thumbMime: SupportedImageMime;
  readonly thumbWidth: number;
  readonly thumbHeight: number;
  readonly thumbBytes: number;
  readonly originalBytes: number;
  readonly originalWidth: number;
  readonly originalHeight: number;
  readonly previewUrl: string;
}

export class ImageProcessError extends Error {
  readonly code: string;
  constructor(code: string, message: string) {
    super(message);
    this.name = 'ImageProcessError';
    this.code = code;
  }
}

function canvasToBlob(canvas: HTMLCanvasElement, mime: SupportedImageMime, quality?: number): Promise<Blob | null> {
  return new Promise((resolve) => {
    canvas.toBlob((blob) => resolve(blob), mime, quality);
  });
}

function hasTransparency(ctx: CanvasRenderingContext2D, width: number, height: number): boolean {
  // Sample a bounded grid on the small thumbnail canvas to avoid multi-megabyte main-thread readback
  const stepX = Math.max(1, Math.floor(width / 64));
  const stepY = Math.max(1, Math.floor(height / 64));
  const data = ctx.getImageData(0, 0, width, height).data;
  for (let y = 0; y < height; y += stepY) {
    for (let x = 0; x < width; x += stepX) {
      const alpha = data[(y * width + x) * 4 + 3];
      if (alpha !== undefined && alpha < 254) {
        return true;
      }
    }
  }
  return false;
}

async function encodeWithinLimit(params: {
  readonly canvas: HTMLCanvasElement;
  readonly preferLossless: boolean;
  readonly transparent: boolean;
  readonly maxBytes: number;
}): Promise<{ readonly blob: Blob; readonly mime: SupportedImageMime } | null> {
  const { canvas, preferLossless, transparent, maxBytes } = params;

  const candidates: Array<{ mime: SupportedImageMime; quality?: number }> = [];

  if (preferLossless) {
    candidates.push({ mime: 'image/png' });
    candidates.push({ mime: 'image/webp', quality: 0.92 });
    candidates.push({ mime: 'image/webp', quality: 0.82 });
    candidates.push({ mime: 'image/webp', quality: 0.7 });
    if (!transparent) {
      candidates.push({ mime: 'image/jpeg', quality: 0.85 });
      candidates.push({ mime: 'image/jpeg', quality: 0.72 });
    }
  } else {
    candidates.push({ mime: 'image/webp', quality: 0.86 });
    candidates.push({ mime: 'image/webp', quality: 0.76 });
    candidates.push({ mime: 'image/webp', quality: 0.64 });
    if (!transparent) {
      candidates.push({ mime: 'image/jpeg', quality: 0.82 });
      candidates.push({ mime: 'image/jpeg', quality: 0.68 });
      candidates.push({ mime: 'image/jpeg', quality: 0.56 });
    } else {
      candidates.push({ mime: 'image/png' });
    }
  }

  for (const candidate of candidates) {
    const blob = await canvasToBlob(canvas, candidate.mime, candidate.quality);
    if (!blob) continue;
    // Some browsers silently fall back to image/png when image/webp encoding is unsupported
    const actualMime =
      blob.type === 'image/png' || blob.type === 'image/jpeg' || blob.type === 'image/webp'
        ? blob.type
        : candidate.mime;
    if (blob.size <= maxBytes) {
      return { blob, mime: actualMime };
    }
  }

  return null;
}

export async function processImageForUpload(file: Blob): Promise<ProcessedImageBundle> {
  if (file.size === 0) {
    throw new ImageProcessError('IMAGE_EMPTY', '所选图片文件为空。');
  }
  if (file.size > LIMITS.IMAGE_INPUT_MAX_BYTES) {
    throw new ImageProcessError(
      'IMAGE_INPUT_TOO_LARGE',
      '原图体积超过 10 MiB 上限，请先裁剪或缩小后再上传（首版不提供无损原图直传）。',
    );
  }

  const rawBuffer = await file.arrayBuffer();
  const rawBytes = new Uint8Array(rawBuffer);

  // Inspect magic bytes, reject SVG/GIF/APNG/animated WebP, and enforce 16 MP BEFORE decoding
  const headerCheck = validateImageBinary(rawBytes, {
    maxBytes: LIMITS.IMAGE_INPUT_MAX_BYTES,
    maxLongEdge: 16_000, // Allow large input edge up to 16 MP before downscaling to 2560px
    maxPixels: LIMITS.IMAGE_MAX_PIXELS,
  });

  if (!headerCheck.ok) {
    throw new ImageProcessError(headerCheck.code, headerCheck.message);
  }

  // Decode respecting EXIF orientation, then redraw onto fresh canvas to strip all EXIF/GPS metadata
  let bitmap: ImageBitmap;
  try {
    bitmap = await createImageBitmap(file, { imageOrientation: 'from-image' });
  } catch {
    throw new ImageProcessError('IMAGE_DECODE_FAILED', '浏览器无法解码该图片，请确认文件未损坏。');
  }

  try {
    const srcWidth = bitmap.width;
    const srcHeight = bitmap.height;
    if (srcWidth * srcHeight > LIMITS.IMAGE_MAX_PIXELS) {
      throw new ImageProcessError(
        'IMAGE_PIXELS_TOO_LARGE',
        '图片总像素超过 1600 万像素上限，请先缩小或裁剪。',
      );
    }

    const longEdge = Math.max(srcWidth, srcHeight);
    const scale = longEdge > LIMITS.IMAGE_MAX_LONG_EDGE ? LIMITS.IMAGE_MAX_LONG_EDGE / longEdge : 1;
    const targetWidth = Math.max(1, Math.round(srcWidth * scale));
    const targetHeight = Math.max(1, Math.round(srcHeight * scale));

    const mainCanvas = document.createElement('canvas');
    mainCanvas.width = targetWidth;
    mainCanvas.height = targetHeight;
    const mainCtx = mainCanvas.getContext('2d');
    if (!mainCtx) {
      throw new ImageProcessError('CANVAS_UNAVAILABLE', '当前浏览器无法初始化画布进行图片压缩。');
    }

    mainCtx.imageSmoothingEnabled = true;
    mainCtx.imageSmoothingQuality = 'high';
    mainCtx.drawImage(bitmap, 0, 0, targetWidth, targetHeight);

    // Prepare thumbnail canvas first (<= 320px edge) so we can detect alpha cheaply & encode in parallel
    const thumbScale = Math.min(1, LIMITS.THUMB_MAX_EDGE / Math.max(targetWidth, targetHeight));
    const thumbWidth = Math.max(1, Math.round(targetWidth * thumbScale));
    const thumbHeight = Math.max(1, Math.round(targetHeight * thumbScale));

    const thumbCanvas = document.createElement('canvas');
    thumbCanvas.width = thumbWidth;
    thumbCanvas.height = thumbHeight;
    const thumbCtx = thumbCanvas.getContext('2d');
    if (!thumbCtx) {
      throw new ImageProcessError('CANVAS_UNAVAILABLE', '无法生成图片缩略图。');
    }
    thumbCtx.imageSmoothingEnabled = true;
    thumbCtx.imageSmoothingQuality = 'high';
    thumbCtx.drawImage(mainCanvas, 0, 0, thumbWidth, thumbHeight);

    const transparent =
      headerCheck.mimeType !== 'image/jpeg' && hasTransparency(thumbCtx, thumbWidth, thumbHeight);
    const preferLossless = headerCheck.mimeType === 'image/png';

    const [mainEncoded, thumbEncoded] = await Promise.all([
      encodeWithinLimit({
        canvas: mainCanvas,
        preferLossless,
        transparent,
        maxBytes: LIMITS.IMAGE_PROCESSED_MAX_BYTES,
      }),
      encodeWithinLimit({
        canvas: thumbCanvas,
        preferLossless: false,
        transparent,
        maxBytes: LIMITS.THUMB_MAX_BYTES,
      }),
    ]);

    if (!mainEncoded) {
      throw new ImageProcessError(
        'IMAGE_STILL_TOO_LARGE',
        '压缩后主图仍超过 1 MiB 上限，请先裁剪或缩小尺寸；如需发送超大原图，首版暂不支持。',
      );
    }

    if (!thumbEncoded) {
      throw new ImageProcessError('THUMB_TOO_LARGE', '缩略图压缩后仍超过 32 KiB，请裁剪图片后重试。');
    }

    const previewUrl = URL.createObjectURL(mainEncoded.blob);

    return {
      imageBlob: mainEncoded.blob,
      imageMime: mainEncoded.mime,
      imageWidth: targetWidth,
      imageHeight: targetHeight,
      imageBytes: mainEncoded.blob.size,
      thumbBlob: thumbEncoded.blob,
      thumbMime: thumbEncoded.mime,
      thumbWidth,
      thumbHeight,
      thumbBytes: thumbEncoded.blob.size,
      originalBytes: file.size,
      originalWidth: srcWidth,
      originalHeight: srcHeight,
      previewUrl,
    };
  } finally {
    bitmap.close();
  }
}

export async function convertBlobToPngForClipboard(blob: Blob): Promise<Blob> {
  if (blob.type === 'image/png') {
    return blob;
  }
  const bitmap = await createImageBitmap(blob);
  try {
    const canvas = document.createElement('canvas');
    canvas.width = bitmap.width;
    canvas.height = bitmap.height;
    const ctx = canvas.getContext('2d');
    if (!ctx) {
      throw new Error('无法初始化画布');
    }
    ctx.drawImage(bitmap, 0, 0);
    const pngBlob = await canvasToBlob(canvas, 'image/png');
    if (!pngBlob) {
      throw new Error('无法转换为 PNG 剪贴板格式');
    }
    return pngBlob;
  } finally {
    bitmap.close();
  }
}
