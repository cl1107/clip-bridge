import type { SupportedImageMime } from '../shared/constants';

export type ImageValidationResult =
  | {
      readonly ok: true;
      readonly mimeType: SupportedImageMime;
      readonly width: number;
      readonly height: number;
      readonly bytes: number;
    }
  | {
      readonly ok: false;
      readonly code: string;
      readonly message: string;
    };

export interface ImageValidationOptions {
  readonly maxBytes: number;
  readonly maxLongEdge: number;
  readonly maxPixels: number;
}

const PNG_SIGNATURE = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a] as const;

function readUint16BE(bytes: Uint8Array, offset: number): number {
  return ((bytes[offset]! << 8) | bytes[offset + 1]!) >>> 0;
}

function readUint32BE(bytes: Uint8Array, offset: number): number {
  return (
    ((bytes[offset]! << 24) |
      (bytes[offset + 1]! << 16) |
      (bytes[offset + 2]! << 8) |
      bytes[offset + 3]!) >>>
    0
  );
}

function readUint32LE(bytes: Uint8Array, offset: number): number {
  return (
    (bytes[offset]! |
      (bytes[offset + 1]! << 8) |
      (bytes[offset + 2]! << 16) |
      (bytes[offset + 3]! << 24)) >>>
    0
  );
}

function readAscii(bytes: Uint8Array, offset: number, length: number): string {
  let out = '';
  for (let i = 0; i < length; i += 1) {
    out += String.fromCharCode(bytes[offset + i]!);
  }
  return out;
}

function hasPrefix(bytes: Uint8Array, sig: readonly number[]): boolean {
  if (bytes.byteLength < sig.length) return false;
  for (let i = 0; i < sig.length; i += 1) {
    if (bytes[i] !== sig[i]) return false;
  }
  return true;
}

function checkDimensions(
  mimeType: SupportedImageMime,
  width: number,
  height: number,
  byteLength: number,
  opts: ImageValidationOptions,
): ImageValidationResult {
  if (!Number.isInteger(width) || !Number.isInteger(height) || width <= 0 || height <= 0) {
    return { ok: false, code: 'IMAGE_INVALID_DIMENSIONS', message: '图片尺寸无效。' };
  }
  if (Math.max(width, height) > opts.maxLongEdge) {
    return {
      ok: false,
      code: 'IMAGE_EDGE_TOO_LARGE',
      message: `图片长边超过上限（最大 ${opts.maxLongEdge} px）。`,
    };
  }
  if (width * height > opts.maxPixels) {
    return {
      ok: false,
      code: 'IMAGE_PIXELS_TOO_LARGE',
      message: `图片总像素超过上限（最大 ${opts.maxPixels} 像素）。`,
    };
  }
  return {
    ok: true,
    mimeType,
    width,
    height,
    bytes: byteLength,
  };
}

function parseStaticPng(bytes: Uint8Array, opts: ImageValidationOptions): ImageValidationResult {
  if (bytes.byteLength < 33) {
    return { ok: false, code: 'IMAGE_MALFORMED', message: 'PNG 图片数据不完整。' };
  }
  let offset = 8;
  let width = 0;
  let height = 0;
  let sawIhdr = false;
  let sawIend = false;
  let chunkCount = 0;

  while (offset + 12 <= bytes.byteLength) {
    chunkCount += 1;
    if (chunkCount > 4096) {
      return { ok: false, code: 'IMAGE_MALFORMED', message: 'PNG 数据块数量异常。' };
    }
    const chunkLen = readUint32BE(bytes, offset);
    const chunkType = readAscii(bytes, offset + 4, 4);
    const dataStart = offset + 8;
    const chunkEnd = dataStart + chunkLen + 4;
    if (chunkLen > 0x7fffffff || chunkEnd > bytes.byteLength) {
      return { ok: false, code: 'IMAGE_MALFORMED', message: 'PNG 数据块长度越界或已截断。' };
    }

    if (!sawIhdr) {
      if (chunkType !== 'IHDR' || chunkLen !== 13) {
        return { ok: false, code: 'IMAGE_MALFORMED', message: 'PNG 缺少有效的 IHDR 头。' };
      }
      width = readUint32BE(bytes, dataStart);
      height = readUint32BE(bytes, dataStart + 4);
      sawIhdr = true;
    } else if (chunkType === 'acTL') {
      return {
        ok: false,
        code: 'IMAGE_ANIMATED_FORBIDDEN',
        message: '不支持动态 APNG，仅支持静态 PNG、JPEG、WebP 图片。',
      };
    } else if (chunkType === 'IEND') {
      if (chunkLen !== 0) {
        return { ok: false, code: 'IMAGE_MALFORMED', message: 'PNG IEND 块无效。' };
      }
      sawIend = true;
      offset = chunkEnd;
      break;
    }

    offset = chunkEnd;
  }

  if (!sawIhdr || !sawIend) {
    return { ok: false, code: 'IMAGE_MALFORMED', message: 'PNG 缺少结束标记或结构损坏。' };
  }

  return checkDimensions('image/png', width, height, bytes.byteLength, opts);
}

function parseStaticJpeg(bytes: Uint8Array, opts: ImageValidationOptions): ImageValidationResult {
  if (bytes.byteLength < 4 || bytes[0] !== 0xff || bytes[1] !== 0xd8) {
    return { ok: false, code: 'IMAGE_MALFORMED', message: 'JPEG 文件头无效。' };
  }

  let offset = 2;
  let width = 0;
  let height = 0;
  let sawSof = false;
  let sawEoi = false;

  while (offset < bytes.byteLength) {
    // Expect 0xFF marker prefix
    if (bytes[offset] !== 0xff) {
      return { ok: false, code: 'IMAGE_MALFORMED', message: 'JPEG 标记结构损坏。' };
    }
    while (offset < bytes.byteLength && bytes[offset] === 0xff) {
      offset += 1;
    }
    if (offset >= bytes.byteLength) {
      break;
    }

    const marker = bytes[offset]!;
    offset += 1;

    if (marker === 0xd9) {
      sawEoi = true;
      break;
    }
    if (marker === 0x00 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7) || marker === 0xd8) {
      continue;
    }

    if (offset + 2 > bytes.byteLength) {
      return { ok: false, code: 'IMAGE_MALFORMED', message: 'JPEG 段长度不完整。' };
    }
    const segLen = readUint16BE(bytes, offset);
    if (segLen < 2 || offset + segLen > bytes.byteLength) {
      return { ok: false, code: 'IMAGE_MALFORMED', message: 'JPEG 段长度越界。' };
    }

    // SOF0 (Baseline), SOF1 (Extended sequential), SOF2 (Progressive)
    if ((marker === 0xc0 || marker === 0xc1 || marker === 0xc2) && !sawSof) {
      if (segLen < 8) {
        return { ok: false, code: 'IMAGE_MALFORMED', message: 'JPEG 帧头长度不足。' };
      }
      height = readUint16BE(bytes, offset + 3);
      width = readUint16BE(bytes, offset + 5);
      sawSof = true;
    }

    offset += segLen;

    if (marker === 0xda) {
      // SOS: scan entropy-coded data until EOI (0xFF 0xD9) or next non-stuffed/non-restart marker
      while (offset + 1 < bytes.byteLength) {
        if (bytes[offset] === 0xff) {
          const next = bytes[offset + 1]!;
          if (next === 0x00 || (next >= 0xd0 && next <= 0xd7) || next === 0xff) {
            offset += next === 0xff ? 1 : 2;
            continue;
          }
          if (next === 0xd9) {
            sawEoi = true;
            offset += 2;
            break;
          }
          // Another marker (e.g., progressive JPEG next scan)
          break;
        }
        offset += 1;
      }
      if (sawEoi) break;
    }
  }

  if (!sawSof || !sawEoi) {
    return { ok: false, code: 'IMAGE_MALFORMED', message: 'JPEG 缺少帧信息或未正常结束。' };
  }

  return checkDimensions('image/jpeg', width, height, bytes.byteLength, opts);
}

function parseStaticWebp(bytes: Uint8Array, opts: ImageValidationOptions): ImageValidationResult {
  if (bytes.byteLength < 16) {
    return { ok: false, code: 'IMAGE_MALFORMED', message: 'WebP 图片数据不完整。' };
  }
  if (readAscii(bytes, 0, 4) !== 'RIFF' || readAscii(bytes, 8, 4) !== 'WEBP') {
    return { ok: false, code: 'IMAGE_MALFORMED', message: 'WebP 文件头无效。' };
  }
  const riffSize = readUint32LE(bytes, 4);
  if (riffSize < 4 || riffSize + 8 > bytes.byteLength) {
    return { ok: false, code: 'IMAGE_MALFORMED', message: 'WebP RIFF 长度无效或已截断。' };
  }

  const endOffset = riffSize + 8;
  let offset = 12;
  let width = 0;
  let height = 0;
  let sawDimensions = false;

  while (offset + 8 <= endOffset) {
    const fourcc = readAscii(bytes, offset, 4);
    const chunkSize = readUint32LE(bytes, offset + 4);
    const dataStart = offset + 8;
    const paddedSize = chunkSize + (chunkSize & 1);
    if (dataStart + chunkSize > endOffset) {
      return { ok: false, code: 'IMAGE_MALFORMED', message: 'WebP 数据块长度越界。' };
    }

    if (fourcc === 'ANIM' || fourcc === 'ANMF') {
      return {
        ok: false,
        code: 'IMAGE_ANIMATED_FORBIDDEN',
        message: '不支持动态 WebP，仅支持静态 PNG、JPEG、WebP 图片。',
      };
    }

    if (fourcc === 'VP8X') {
      if (chunkSize < 10) {
        return { ok: false, code: 'IMAGE_MALFORMED', message: 'WebP VP8X 头损坏。' };
      }
      const flags = bytes[dataStart]!;
      if ((flags & 0x02) !== 0) {
        return {
          ok: false,
          code: 'IMAGE_ANIMATED_FORBIDDEN',
          message: '不支持动态 WebP，仅支持静态 PNG、JPEG、WebP 图片。',
        };
      }
      width =
        1 + (bytes[dataStart + 4]! | (bytes[dataStart + 5]! << 8) | (bytes[dataStart + 6]! << 16));
      height =
        1 + (bytes[dataStart + 7]! | (bytes[dataStart + 8]! << 8) | (bytes[dataStart + 9]! << 16));
      sawDimensions = true;
    } else if (fourcc === 'VP8 ' && !sawDimensions) {
      if (chunkSize < 10) {
        return { ok: false, code: 'IMAGE_MALFORMED', message: 'WebP VP8 帧头损坏。' };
      }
      const frameTag0 = bytes[dataStart]!;
      if ((frameTag0 & 0x01) !== 0) {
        return { ok: false, code: 'IMAGE_MALFORMED', message: 'WebP VP8 非关键帧不受支持。' };
      }
      if (
        bytes[dataStart + 3] !== 0x9d ||
        bytes[dataStart + 4] !== 0x01 ||
        bytes[dataStart + 5] !== 0x2a
      ) {
        return { ok: false, code: 'IMAGE_MALFORMED', message: 'WebP VP8 帧同步码无效。' };
      }
      width = (bytes[dataStart + 6]! | (bytes[dataStart + 7]! << 8)) & 0x3fff;
      height = (bytes[dataStart + 8]! | (bytes[dataStart + 9]! << 8)) & 0x3fff;
      sawDimensions = true;
    } else if (fourcc === 'VP8L' && !sawDimensions) {
      if (chunkSize < 5 || bytes[dataStart] !== 0x2f) {
        return { ok: false, code: 'IMAGE_MALFORMED', message: 'WebP VP8L 头损坏。' };
      }
      const bits = readUint32LE(bytes, dataStart + 1);
      width = (bits & 0x3fff) + 1;
      height = ((bits >>> 14) & 0x3fff) + 1;
      sawDimensions = true;
    }

    offset = dataStart + paddedSize;
  }

  if (!sawDimensions) {
    return { ok: false, code: 'IMAGE_MALFORMED', message: 'WebP 缺少图像尺寸信息。' };
  }

  return checkDimensions('image/webp', width, height, bytes.byteLength, opts);
}

export function validateImageBinary(
  bytes: Uint8Array,
  opts: ImageValidationOptions,
): ImageValidationResult {
  if (bytes.byteLength === 0) {
    return { ok: false, code: 'IMAGE_EMPTY', message: '图片内容为空。' };
  }
  if (bytes.byteLength > opts.maxBytes) {
    return {
      ok: false,
      code: 'IMAGE_TOO_LARGE',
      message: `图片体积超过上限（最大 ${Math.floor(opts.maxBytes / 1024)} KiB）。`,
    };
  }

  if (hasPrefix(bytes, PNG_SIGNATURE)) {
    return parseStaticPng(bytes, opts);
  }
  if (bytes.byteLength >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
    return parseStaticJpeg(bytes, opts);
  }
  if (
    bytes.byteLength >= 12 &&
    readAscii(bytes, 0, 4) === 'RIFF' &&
    readAscii(bytes, 8, 4) === 'WEBP'
  ) {
    return parseStaticWebp(bytes, opts);
  }

  return {
    ok: false,
    code: 'IMAGE_FORMAT_UNSUPPORTED',
    message: '仅支持静态 PNG、JPEG、WebP 图片，已拒绝不支持或伪装格式的文件。',
  };
}
