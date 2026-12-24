import {
  DEFAULT_TTL_SECONDS,
  LIMITS,
  isAllowedTtl,
  type AllowedTtlSeconds,
  type SupportedImageMime,
} from '../shared/constants';
import type {
  ClearAllResponse,
  ClipDetail,
  ClipListResponse,
  CreateClipResponse,
  DeleteClipResponse,
  SessionResponse,
  SyncResponse,
} from '../shared/types';
import { authenticateRequest } from './auth';
import { buildLimitsSnapshot, loadRuntimeConfig } from './config';
import { getKeyRing } from './crypto';
import { validateImageBinary } from './imageValidation';
import {
  buildUsageSnapshot,
  clearAllUserClips,
  computeSiteStatus,
  createClipAtomic,
  deleteUserClip,
  getSiteStatsWithDbSize,
  getUserClipBinaryBlob,
  getUserClipDetail,
  listUserClips,
  reclaimExpiredClips,
  resolveOrCreateUser,
} from './repository';
import {
  applyApiSecurityHeaders,
  defaultSafeLogger,
  enforceMutationSecurity,
  errorResponse,
  jsonResponse,
  validateRequestOrigin,
} from './security';
import { AppError, type AppDeps, type Env } from './types';

const textEncoder = new TextEncoder();
const CLIP_ID_RE = /^clp_[a-f0-9]{32}$/;
const IDEMPOTENCY_KEY_RE = /^[A-Za-z0-9._:-]{8,128}$/;

function sanitizeDeviceAlias(raw: unknown): string {
  if (typeof raw !== 'string') return '未命名设备';
  const cleaned = raw.replace(/[\u0000-\u001f\u007f]/g, '').trim();
  if (cleaned.length === 0) return '未命名设备';
  return Array.from(cleaned).slice(0, LIMITS.DEVICE_ALIAS_MAX_CHARS).join('');
}

function parseTtlSeconds(raw: unknown): AllowedTtlSeconds {
  if (raw === undefined || raw === null || raw === '') {
    return DEFAULT_TTL_SECONDS;
  }
  const num = typeof raw === 'number' ? raw : Number.parseInt(String(raw), 10);
  if (!Number.isInteger(num) || !isAllowedTtl(num)) {
    throw new AppError(
      400,
      'INVALID_TTL',
      '有效期仅支持 10 分钟、1 小时、24 小时或 7 天。',
    );
  }
  return num;
}

function parseIdempotencyKey(raw: unknown): string {
  if (typeof raw !== 'string' || !IDEMPOTENCY_KEY_RE.test(raw.trim())) {
    throw new AppError(400, 'INVALID_IDEMPOTENCY_KEY', '请求缺少有效的幂等标识。');
  }
  return raw.trim();
}

function isBinaryFormFile(
  value: unknown,
): value is { readonly size: number; arrayBuffer(): Promise<ArrayBuffer> } {
  return (
    typeof value === 'object' &&
    value !== null &&
    'size' in value &&
    typeof (value as { size?: unknown }).size === 'number' &&
    'arrayBuffer' in value &&
    typeof (value as { arrayBuffer?: unknown }).arrayBuffer === 'function'
  );
}

function mimeToExt(mime: SupportedImageMime): string {
  switch (mime) {
    case 'image/png':
      return 'png';
    case 'image/jpeg':
      return 'jpg';
    case 'image/webp':
      return 'webp';
  }
}

// Bound streamed uploads even when the request has no Content-Length.
async function readLimitedBody(request: Request, limit: number): Promise<Uint8Array> {
  const tooLarge = new AppError(413, 'PAYLOAD_TOO_LARGE', '请求体体积超过限制。');
  if (Number(request.headers.get('Content-Length')) > limit) throw tooLarge;
  if (!request.body) return new Uint8Array();
  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let length = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      length += value.byteLength;
      if (length > limit) {
        await reader.cancel();
        throw tooLarge;
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  const bytes = new Uint8Array(length);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return bytes;
}

async function parseJsonObject(request: Request, maxBytes: number): Promise<Record<string, unknown>> {
  const contentType = request.headers.get('Content-Type')?.toLowerCase() ?? '';
  if (!contentType.includes('application/json')) {
    throw new AppError(415, 'UNSUPPORTED_MEDIA_TYPE', '请使用 application/json 格式提交。');
  }
  const buffer = await readLimitedBody(request, maxBytes);
  let parsed: unknown;
  try {
    parsed = JSON.parse(new TextDecoder().decode(buffer));
  } catch {
    throw new AppError(400, 'INVALID_JSON', '请求体不是有效的 JSON。');
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    throw new AppError(400, 'INVALID_JSON', '请求体必须为 JSON 对象。');
  }
  return parsed as Record<string, unknown>;
}

function buildBinaryImageResponse(params: {
  readonly bytes: Uint8Array;
  readonly mimeType: SupportedImageMime;
  readonly clipId: string;
  readonly download: boolean;
}): Response {
  const headers = new Headers();
  headers.set('Content-Type', params.mimeType);
  headers.set('Content-Length', String(params.bytes.byteLength));
  const ext = mimeToExt(params.mimeType);
  headers.set(
    'Content-Disposition',
    params.download ? `attachment; filename="${params.clipId}.${ext}"` : 'inline',
  );
  applyApiSecurityHeaders(headers);
  return new Response(params.bytes, { status: 200, headers });
}

export function createApp(deps: AppDeps = {}) {
  const nowFn = deps.now ?? (() => Date.now());
  const log = deps.log ?? defaultSafeLogger;

  async function handleApi(request: Request, env: Env): Promise<Response> {
    const startMs = nowFn();
    const requestId = crypto.randomUUID();
    const url = new URL(request.url);
    const pathname = url.pathname;
    const method = request.method.toUpperCase();

    try {
      // Never serve CORS preflight or open cross-origin APIs
      if (method === 'OPTIONS') {
        throw new AppError(405, 'METHOD_NOT_ALLOWED', '不支持跨域预检请求。');
      }

      // 1. Fail closed if Access auth or encryption secret is missing/invalid
      const config = loadRuntimeConfig(env);
      const keyRing = getKeyRing(config.encKeysRaw);
      const expectedOrigin = validateRequestOrigin(request, config);

      // 2. Authenticate via cryptographic Cloudflare Access JWT verification
      const nowMs = nowFn();
      const identity = await authenticateRequest({
        request,
        config,
        nowMs,
        ...(deps.fetchJwks ? { fetchJwks: deps.fetchJwks } : {}),
      });

      // 3. Map verified identity to persistent internal user ID (anti-takeover)
      const user = await resolveOrCreateUser({
        db: env.DB,
        identity,
        config,
        nowMs,
      });

      // A tab opened before a cookie/account change must never mix two users' data.
      const expectedUser = request.headers.get('X-Clip-User');
      if (expectedUser !== null && expectedUser !== user.id) {
        throw new AppError(401, 'AUTH_ACCOUNT_CHANGED', '登录账号已切换，请刷新页面。');
      }

      // 4. Enforce Origin + Sec-Fetch-Site + CSRF token on all mutating methods
      const isMutation = method === 'POST' || method === 'DELETE' || method === 'PUT' || method === 'PATCH';
      if (isMutation) {
        await enforceMutationSecurity({
          request,
          expectedOrigin,
          keyRing,
          userId: user.id,
          identity,
        });
      }

      // 5. Route handlers
      if (pathname === '/api/v1/session') {
        if (method !== 'GET') {
          throw new AppError(405, 'METHOD_NOT_ALLOWED', '不支持的请求方法。');
        }
        const [csrfToken, { siteStats, dbBytes }] = await Promise.all([
          keyRing.createCsrfToken({
            userId: user.id,
            subject: identity.subject,
            tokenIat: identity.tokenIat,
          }),
          getSiteStatsWithDbSize(env.DB, config, deps.getDbSizeOverride),
        ]);
        const body: SessionResponse = {
          user: { id: user.id, email: user.email },
          csrfToken,
          revision: user.revision,
          serverTime: nowMs,
          usage: buildUsageSnapshot(user, config),
          siteStatus: computeSiteStatus({ siteStats, dbBytes, config }),
          limits: buildLimitsSnapshot(config),
        };
        return jsonResponse(body);
      }

      if (pathname === '/api/v1/sync') {
        if (method !== 'GET') {
          throw new AppError(405, 'METHOD_NOT_ALLOWED', '不支持的请求方法。');
        }
        const { siteStats, dbBytes } = await getSiteStatsWithDbSize(
          env.DB,
          config,
          deps.getDbSizeOverride,
        );
        const body: SyncResponse = {
          revision: user.revision,
          serverTime: nowMs,
          usage: buildUsageSnapshot(user, config),
          siteStatus: computeSiteStatus({ siteStats, dbBytes, config }),
        };
        return jsonResponse(body);
      }

      if (pathname === '/api/v1/logout') {
        if (method !== 'POST') {
          throw new AppError(405, 'METHOD_NOT_ALLOWED', '不支持的请求方法。');
        }
        const headers = new Headers();
        headers.append(
          'Set-Cookie',
          'CF_Authorization=; Path=/; Max-Age=0; HttpOnly; Secure; SameSite=Lax',
        );
        return jsonResponse({ ok: true, logoutUrl: '/cdn-cgi/access/logout' }, 200, headers);
      }

      if (pathname === '/api/v1/clips') {
        if (method === 'GET') {
          const kindRaw = url.searchParams.get('kind') ?? 'all';
          if (kindRaw !== 'all' && kindRaw !== 'text' && kindRaw !== 'image') {
            throw new AppError(400, 'INVALID_KIND', '筛选类型仅支持 all、text 或 image。');
          }
          const limitRaw = url.searchParams.get('limit');
          let limit: number = LIMITS.DEFAULT_PAGE_SIZE;
          if (limitRaw !== null && limitRaw !== '') {
            const parsedLimit = Number.parseInt(limitRaw, 10);
            if (!Number.isInteger(parsedLimit) || parsedLimit < 1 || parsedLimit > LIMITS.MAX_PAGE_SIZE) {
              throw new AppError(400, 'INVALID_LIMIT', `每页数量需在 1-${LIMITS.MAX_PAGE_SIZE} 之间。`);
            }
            limit = parsedLimit;
          }
          const cursorRaw = url.searchParams.get('cursor');
          let cursor: number | null = null;
          if (cursorRaw !== null && cursorRaw !== '') {
            const parsedCursor = Number.parseInt(cursorRaw, 10);
            if (!Number.isInteger(parsedCursor) || parsedCursor <= 0) {
              throw new AppError(400, 'INVALID_CURSOR', '分页游标无效。');
            }
            cursor = parsedCursor;
          }

          const [{ items, nextCursor }, { siteStats, dbBytes }] = await Promise.all([
            listUserClips({
              db: env.DB,
              userId: user.id,
              kind: kindRaw,
              cursor,
              limit,
              nowMs,
              keyRing,
            }),
            getSiteStatsWithDbSize(env.DB, config, deps.getDbSizeOverride),
          ]);

          const body: ClipListResponse = {
            items,
            nextCursor,
            revision: user.revision,
            serverTime: nowMs,
            usage: buildUsageSnapshot(user, config),
            siteStatus: computeSiteStatus({ siteStats, dbBytes, config }),
          };
          return jsonResponse(body);
        }

        if (method === 'DELETE') {
          const payload = await parseJsonObject(request, 2048);
          if (payload['confirm'] !== 'CLEAR_ALL') {
            throw new AppError(400, 'CONFIRMATION_REQUIRED', '清空全部记录需要二次确认。');
          }
          const result = await clearAllUserClips({
            db: env.DB,
            userId: user.id,
            nowMs,
          });
          const body: ClearAllResponse = {
            deletedCount: result.deletedCount,
            revision: result.user.revision,
            serverTime: nowMs,
            usage: buildUsageSnapshot(result.user, config),
          };
          return jsonResponse(body);
        }

        throw new AppError(405, 'METHOD_NOT_ALLOWED', '不支持的请求方法。');
      }

      if (pathname === '/api/v1/clips/text') {
        if (method !== 'POST') {
          throw new AppError(405, 'METHOD_NOT_ALLOWED', '不支持的请求方法。');
        }
        // Allow up to ~96 KiB JSON wrapper around 64 KiB UTF-8 text
        const payload = await parseJsonObject(request, 6 * LIMITS.TEXT_MAX_BYTES + 2048);
        const text = payload['text'];
        if (typeof text !== 'string') {
          throw new AppError(400, 'TEXT_REQUIRED', '请输入要发送的文本内容。');
        }
        if (text.trim().length === 0) {
          throw new AppError(400, 'TEXT_BLANK', '不能发送空白文本。');
        }
        const textBytes = textEncoder.encode(text);
        if (textBytes.byteLength > LIMITS.TEXT_MAX_BYTES) {
          throw new AppError(
            413,
            'TEXT_TOO_LARGE',
            `文本超过上限（最大 ${Math.floor(LIMITS.TEXT_MAX_BYTES / 1024)} KiB UTF-8）。`,
          );
        }

        const deviceAlias = sanitizeDeviceAlias(payload['deviceAlias']);
        const ttlSeconds = parseTtlSeconds(payload['ttlSeconds']);
        const idempotencyKey = parseIdempotencyKey(payload['idempotencyKey']);

        const created = await createClipAtomic({
          db: env.DB,
          user,
          config,
          keyRing,
          nowMs,
          ...(deps.getDbSizeOverride ? { getDbSizeOverride: deps.getDbSizeOverride } : {}),
          input: {
            kind: 'text',
            text,
            textBytes,
            textCharCount: Array.from(text).length,
            deviceAlias,
            ttlSeconds,
            idempotencyKey,
          },
        });

        const body: CreateClipResponse = {
          clip: created.clip,
          idempotentReplay: created.idempotentReplay,
          revision: created.user.revision,
          serverTime: nowMs,
          usage: buildUsageSnapshot(created.user, config),
        };
        return jsonResponse(body, created.idempotentReplay ? 200 : 201);
      }

      if (pathname === '/api/v1/clips/image') {
        if (method !== 'POST') {
          throw new AppError(405, 'METHOD_NOT_ALLOWED', '不支持的请求方法。');
        }
        const contentType = request.headers.get('Content-Type')?.toLowerCase() ?? '';
        if (!contentType.includes('multipart/form-data')) {
          throw new AppError(415, 'UNSUPPORTED_MEDIA_TYPE', '图片上传必须使用 multipart/form-data 二进制表单。');
        }

        const payload = await readLimitedBody(
          request,
          LIMITS.IMAGE_PROCESSED_MAX_BYTES + LIMITS.THUMB_MAX_BYTES + 64 * 1024,
        );
        let formData: FormData;
        try {
          formData = await new Response(payload, {
            headers: { 'Content-Type': request.headers.get('Content-Type') ?? '' },
          }).formData();
        } catch {
          throw new AppError(400, 'INVALID_MULTIPART', '无法解析图片表单数据。');
        }

        const imageEntries = formData.getAll('image');
        const thumbEntries = formData.getAll('thumbnail');
        if (imageEntries.length !== 1 || thumbEntries.length !== 1) {
          throw new AppError(400, 'SINGLE_IMAGE_REQUIRED', '每次仅允许上传一张图片及其缩略图。');
        }

        const imagePart: unknown = imageEntries[0];
        const thumbPart: unknown = thumbEntries[0];
        if (!isBinaryFormFile(imagePart) || !isBinaryFormFile(thumbPart)) {
          throw new AppError(400, 'IMAGE_BINARY_REQUIRED', '图片和缩略图必须为二进制文件。');
        }

        if (imagePart.size > LIMITS.IMAGE_PROCESSED_MAX_BYTES) {
          throw new AppError(413, 'IMAGE_TOO_LARGE', '处理后主图不能超过 1 MiB，请裁剪或缩小后重试。');
        }
        if (thumbPart.size > LIMITS.THUMB_MAX_BYTES) {
          throw new AppError(413, 'THUMB_TOO_LARGE', '缩略图不能超过 32 KiB。');
        }

        const [imageBuffer, thumbBuffer] = await Promise.all([
          imagePart.arrayBuffer(),
          thumbPart.arrayBuffer(),
        ]);
        const imageBytes = new Uint8Array(imageBuffer);
        const thumbBytes = new Uint8Array(thumbBuffer);

        const imageCheck = validateImageBinary(imageBytes, {
          maxBytes: LIMITS.IMAGE_PROCESSED_MAX_BYTES,
          maxLongEdge: LIMITS.IMAGE_MAX_LONG_EDGE,
          maxPixels: LIMITS.IMAGE_MAX_PIXELS,
        });
        if (!imageCheck.ok) {
          throw new AppError(400, imageCheck.code, imageCheck.message);
        }

        const thumbCheck = validateImageBinary(thumbBytes, {
          maxBytes: LIMITS.THUMB_MAX_BYTES,
          maxLongEdge: LIMITS.THUMB_MAX_EDGE * 2,
          maxPixels: LIMITS.THUMB_MAX_EDGE * LIMITS.THUMB_MAX_EDGE * 4,
        });
        if (!thumbCheck.ok) {
          throw new AppError(400, thumbCheck.code, `缩略图校验失败：${thumbCheck.message}`);
        }

        const deviceAlias = sanitizeDeviceAlias(formData.get('deviceAlias'));
        const ttlSeconds = parseTtlSeconds(formData.get('ttlSeconds'));
        const idempotencyKey = parseIdempotencyKey(formData.get('idempotencyKey'));

        const created = await createClipAtomic({
          db: env.DB,
          user,
          config,
          keyRing,
          nowMs,
          ...(deps.getDbSizeOverride ? { getDbSizeOverride: deps.getDbSizeOverride } : {}),
          input: {
            kind: 'image',
            imageBytes,
            imageMimeType: imageCheck.mimeType,
            imageWidth: imageCheck.width,
            imageHeight: imageCheck.height,
            thumbBytes,
            thumbMimeType: thumbCheck.mimeType,
            thumbWidth: thumbCheck.width,
            thumbHeight: thumbCheck.height,
            deviceAlias,
            ttlSeconds,
            idempotencyKey,
          },
        });

        const body: CreateClipResponse = {
          clip: created.clip,
          idempotentReplay: created.idempotentReplay,
          revision: created.user.revision,
          serverTime: nowMs,
          usage: buildUsageSnapshot(created.user, config),
        };
        return jsonResponse(body, created.idempotentReplay ? 200 : 201);
      }

      // Single-clip routes: /api/v1/clips/:id, /api/v1/clips/:id/thumb, /api/v1/clips/:id/image
      const clipMatch = /^\/api\/v1\/clips\/([^/]+)(?:\/(thumb|image))?$/.exec(pathname);
      if (clipMatch) {
        const clipId = clipMatch[1] ?? '';
        const subResource = clipMatch[2];

        // Return identical 404 whether ID is malformed, unknown, expired, or belongs to another user
        if (!CLIP_ID_RE.test(clipId)) {
          throw new AppError(404, 'CLIP_NOT_FOUND', '记录不存在或已过期。');
        }

        if (!subResource) {
          if (method === 'GET') {
            const detail = await getUserClipDetail({
              db: env.DB,
              userId: user.id,
              clipId,
              nowMs,
              keyRing,
            });
            if (!detail) {
              throw new AppError(404, 'CLIP_NOT_FOUND', '记录不存在或已过期。');
            }
            const responseBody: { readonly clip: ClipDetail; readonly serverTime: number } = {
              clip:
                detail.kind === 'text'
                  ? { ...detail.summary, text: detail.text }
                  : {
                      ...detail.summary,
                      imageUrl: `/api/v1/clips/${clipId}/image`,
                      thumbUrl: `/api/v1/clips/${clipId}/thumb`,
                    },
              serverTime: nowMs,
            };
            return jsonResponse(responseBody);
          }

          if (method === 'DELETE') {
            const result = await deleteUserClip({
              db: env.DB,
              userId: user.id,
              clipId,
              nowMs,
            });
            if (!result.deleted) {
              throw new AppError(404, 'CLIP_NOT_FOUND', '记录不存在或已删除。');
            }
            const body: DeleteClipResponse = {
              deleted: true,
              revision: result.user.revision,
              serverTime: nowMs,
              usage: buildUsageSnapshot(result.user, config),
            };
            return jsonResponse(body);
          }

          throw new AppError(405, 'METHOD_NOT_ALLOWED', '不支持的请求方法。');
        }

        if (method !== 'GET') {
          throw new AppError(405, 'METHOD_NOT_ALLOWED', '不支持的请求方法。');
        }

        const blobKind = subResource === 'thumb' ? 'thumb' : 'image';
        const blob = await getUserClipBinaryBlob({
          db: env.DB,
          userId: user.id,
          clipId,
          blobKind,
          nowMs,
          keyRing,
        });
        if (!blob) {
          throw new AppError(404, 'CLIP_NOT_FOUND', '记录不存在或已过期。');
        }

        const download = blobKind === 'image' && url.searchParams.get('download') === '1';
        return buildBinaryImageResponse({
          bytes: blob.bytes,
          mimeType: blob.mimeType,
          clipId,
          download,
        });
      }

      throw new AppError(404, 'NOT_FOUND', '接口路径不存在。');
    } catch (err) {
      const appErr =
        err instanceof AppError
          ? err
          : new AppError(500, 'INTERNAL_ERROR', '服务处理请求时发生内部错误。');

      log({
        level: appErr.status >= 500 ? 'error' : 'warn',
        event: 'api_error',
        requestId,
        method,
        path: pathname,
        status: appErr.status,
        code: appErr.code,
        durationMs: nowFn() - startMs,
      });

      return errorResponse(appErr);
    }
  }

  async function handleScheduled(env: Env): Promise<{
    readonly deletedCount: number;
    readonly cleanedTombstones: number;
  }> {
    const nowMs = nowFn();
    let totalDeleted = 0;
    let totalTombstones = 0;

    // Small bounded batches per hourly tick to stay well under Workers Free 10 ms CPU & D1 write limits
    for (let round = 0; round < 5; round += 1) {
      const res = await reclaimExpiredClips({
        db: env.DB,
        nowMs,
        batchSize: LIMITS.CLEANUP_BATCH_SIZE,
        cleanHousekeeping: round === 0,
      });
      totalDeleted += res.deletedCount;
      totalTombstones += res.cleanedTombstones;
      if (res.deletedCount < LIMITS.CLEANUP_BATCH_SIZE) {
        break;
      }
    }

    log({
      level: 'info',
      event: 'cron_cleanup',
      requestId: crypto.randomUUID(),
      meta: {
        deletedCount: totalDeleted,
        cleanedTombstones: totalTombstones,
      },
    });

    return {
      deletedCount: totalDeleted,
      cleanedTombstones: totalTombstones,
    };
  }

  return {
    async fetch(request: Request, env: Env): Promise<Response> {
      const url = new URL(request.url);
      if (url.pathname.startsWith('/api/')) {
        return handleApi(request, env);
      }
      if (env.ASSETS) {
        return env.ASSETS.fetch(request);
      }
      return errorResponse(new AppError(404, 'NOT_FOUND', '资源不存在。'));
    },
    scheduled: handleScheduled,
  };
}
