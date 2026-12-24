import type { ApiErrorBody } from '../shared/types';
import type { RuntimeConfig } from './config';
import type { CsrfBinding, KeyRing } from './crypto';
import { AppError, type SafeLogEntry } from './types';

export function applyApiSecurityHeaders(headers: Headers): Headers {
  headers.set('X-Content-Type-Options', 'nosniff');
  headers.set('X-Frame-Options', 'DENY');
  headers.set('Referrer-Policy', 'no-referrer');
  headers.set('Cache-Control', 'private, no-store, no-cache, must-revalidate');
  headers.set('Pragma', 'no-cache');
  headers.set('Cross-Origin-Resource-Policy', 'same-origin');
  headers.set('Cross-Origin-Opener-Policy', 'same-origin');
  headers.set('Content-Security-Policy', "default-src 'none'; frame-ancestors 'none'; sandbox");
  return headers;
}

export function jsonResponse<T>(data: T, status = 200, extraHeaders?: HeadersInit): Response {
  const headers = new Headers(extraHeaders);
  headers.set('Content-Type', 'application/json; charset=utf-8');
  applyApiSecurityHeaders(headers);
  return new Response(JSON.stringify(data), { status, headers });
}

export function errorResponse(err: AppError): Response {
  const body: ApiErrorBody = {
    error: {
      code: err.code,
      message: err.message,
      ...(err.retryAfterSeconds !== undefined
        ? { retryAfterSeconds: err.retryAfterSeconds }
        : {}),
    },
  };
  const extra: Record<string, string> = {};
  if (err.retryAfterSeconds !== undefined) {
    extra['Retry-After'] = String(Math.max(1, Math.ceil(err.retryAfterSeconds)));
  }
  return jsonResponse(body, err.status, extra);
}

export function validateRequestOrigin(request: Request, config: RuntimeConfig): string {
  const url = new URL(request.url);
  const requestOrigin = url.origin;

  if (requestOrigin !== config.appOrigin) {
    throw new AppError(
      403,
      'ORIGIN_HOST_MISMATCH',
      '请求域名与受保护的应用域名不一致，已拒绝访问。',
    );
  }

  const originHeader = request.headers.get('Origin')?.trim();
  if (originHeader && originHeader !== requestOrigin) {
    throw new AppError(403, 'CROSS_ORIGIN_FORBIDDEN', '禁止跨域访问接口。');
  }

  return requestOrigin;
}

export function enforceMutationOrigin(request: Request, expectedOrigin: string): void {
  const originHeader = request.headers.get('Origin')?.trim() ?? '';
  if (originHeader !== expectedOrigin) {
    throw new AppError(403, 'ORIGIN_REQUIRED', '写操作缺少有效的同源 Origin 头。');
  }

  const secFetchSite = request.headers.get('Sec-Fetch-Site')?.trim().toLowerCase();
  if (secFetchSite && secFetchSite !== 'same-origin') {
    throw new AppError(403, 'CROSS_SITE_FORBIDDEN', '写操作仅允许同源页面发起。');
  }
}

export async function enforceMutationSecurity(params: {
  readonly request: Request;
  readonly expectedOrigin: string;
  readonly keyRing: KeyRing;
  readonly csrfBinding: CsrfBinding;
}): Promise<void> {
  enforceMutationOrigin(params.request, params.expectedOrigin);

  const csrfToken = params.request.headers.get('X-CSRF-Token')?.trim() ?? '';
  if (csrfToken === '') {
    throw new AppError(403, 'CSRF_TOKEN_MISSING', '缺少 CSRF 校验令牌，请刷新页面后重试。');
  }

  const valid = await params.keyRing.verifyCsrfToken(csrfToken, params.csrfBinding);
  if (!valid) {
    throw new AppError(403, 'CSRF_TOKEN_INVALID', 'CSRF 校验令牌无效或已失效，请刷新页面。');
  }
}

export function sanitizeUserAgent(raw: string | null): string {
  if (!raw || raw.trim() === '') return '未知客户端';
  const ua = raw.replace(/[\u0000-\u001f\u007f]/g, ' ').trim();
  const os = /iPhone|iPad|iOS/i.test(ua)
    ? 'iOS'
    : /Android/i.test(ua)
      ? 'Android'
      : /Mac OS X|Macintosh/i.test(ua)
        ? 'macOS'
        : /Windows/i.test(ua)
          ? 'Windows'
          : /Linux/i.test(ua)
            ? 'Linux'
            : '其他系统';
  const browser = /Edg\//i.test(ua)
    ? 'Edge'
    : /Chrome\//i.test(ua) && !/Chromium/i.test(ua)
      ? 'Chrome'
      : /Firefox\//i.test(ua)
        ? 'Firefox'
        : /Safari\//i.test(ua) && !/Chrome\//i.test(ua)
          ? 'Safari'
          : '浏览器';
  return `${os} · ${browser}`;
}

export function defaultSafeLogger(_entry: SafeLogEntry): void {
  // Intentionally silent by default in production to guarantee zero body/credential/PII logging.
}
