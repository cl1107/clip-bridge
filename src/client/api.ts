import type { AllowedTtlSeconds } from '../shared/constants';
import type {
  ApiErrorBody,
  ClearAllResponse,
  ClipDetail,
  ClipListResponse,
  CreateClipResponse,
  DeleteClipResponse,
  SessionResponse,
  SyncResponse,
} from '../shared/types';
import type { ProcessedImageBundle } from './imageProcessor';

export class ApiClientError extends Error {
  readonly status: number;
  readonly code: string;
  readonly retryAfterSeconds: number | undefined;

  constructor(status: number, code: string, message: string, retryAfterSeconds?: number) {
    super(message);
    this.name = 'ApiClientError';
    this.status = status;
    this.code = code;
    this.retryAfterSeconds = retryAfterSeconds;
  }

  get isAuthExpired(): boolean {
    return this.status === 401 || this.status === 403;
  }

  get isNetworkError(): boolean {
    return this.status === 0;
  }
}

function isApiErrorBody(value: unknown): value is ApiErrorBody {
  if (typeof value !== 'object' || value === null) return false;
  const err = (value as Record<string, unknown>)['error'];
  if (typeof err !== 'object' || err === null) return false;
  const rec = err as Record<string, unknown>;
  return typeof rec['code'] === 'string' && typeof rec['message'] === 'string';
}

async function parseErrorResponse(response: Response): Promise<ApiClientError> {
  try {
    const parsed: unknown = await response.json();
    if (isApiErrorBody(parsed)) {
      return new ApiClientError(
        response.status,
        parsed.error.code,
        parsed.error.message,
        parsed.error.retryAfterSeconds,
      );
    }
  } catch {
    // Fallback below
  }
  return new ApiClientError(
    response.status,
    `HTTP_${response.status}`,
    response.status === 401
      ? '登录会话已失效，请重新通过 Cloudflare Access 登录。'
      : `请求失败（状态码 ${response.status}）。`,
  );
}

async function fetchWithRetry(
  input: string,
  init: RequestInit,
  maxRetries = 1,
): Promise<Response> {
  let attempt = 0;
  while (true) {
    try {
      const response = await fetch(input, {
        ...init,
        credentials: 'same-origin',
        redirect: 'manual',
        cache: 'no-store',
      });
      if (response.type === 'opaqueredirect') {
        throw new ApiClientError(401, 'AUTH_REQUIRED', '登录已过期，请重新登录。');
      }
      if (response.status >= 502 && response.status <= 504 && attempt < maxRetries) {
        attempt += 1;
        await new Promise((resolve) => setTimeout(resolve, 400 * 2 ** attempt));
        continue;
      }
      return response;
    } catch (error) {
      if (error instanceof ApiClientError) throw error;
      if (attempt < maxRetries) {
        attempt += 1;
        await new Promise((resolve) => setTimeout(resolve, 400 * 2 ** attempt));
        continue;
      }
      throw new ApiClientError(0, 'NETWORK_ERROR', '网络连接异常，请检查网络后重试。');
    }
  }
}

export class ClipBridgeApi {
  private csrfToken = '';
  private userId = '';

  private request(input: string, init: RequestInit, retries = 1): Promise<Response> {
    const headers = new Headers(init.headers);
    headers.set('X-Clip-User', this.userId);
    return fetchWithRetry(input, { ...init, headers }, retries);
  }

  setCsrfToken(token: string): void {
    this.csrfToken = token;
  }

  clearCsrfToken(): void {
    this.csrfToken = '';
  }

  private mutationHeaders(extra?: Record<string, string>): Headers {
    const headers = new Headers(extra);
    if (this.csrfToken) {
      headers.set('X-CSRF-Token', this.csrfToken);
    }
    return headers;
  }

  async getSession(): Promise<SessionResponse> {
    const response = await fetchWithRetry('/api/v1/session', { method: 'GET' }, 1);
    if (!response.ok) {
      throw await parseErrorResponse(response);
    }
    const data = (await response.json()) as SessionResponse;
    this.userId = data.user.id;
    this.csrfToken = data.csrfToken;
    return data;
  }

  async getSync(): Promise<SyncResponse> {
    const response = await this.request('/api/v1/sync', { method: 'GET' }, 0);
    if (!response.ok) {
      throw await parseErrorResponse(response);
    }
    return (await response.json()) as SyncResponse;
  }

  async listClips(params: {
    readonly kind: 'all' | 'text' | 'image';
    readonly cursor?: string | null;
    readonly limit?: number;
  }): Promise<ClipListResponse> {
    const search = new URLSearchParams();
    search.set('kind', params.kind);
    if (params.limit) search.set('limit', String(params.limit));
    if (params.cursor) search.set('cursor', params.cursor);

    const response = await this.request(`/api/v1/clips?${search.toString()}`, { method: 'GET' }, 1);
    if (!response.ok) {
      throw await parseErrorResponse(response);
    }
    return (await response.json()) as ClipListResponse;
  }

  async getClipDetail(clipId: string): Promise<{ readonly clip: ClipDetail; readonly serverTime: number }> {
    const response = await this.request(
      `/api/v1/clips/${encodeURIComponent(clipId)}`,
      { method: 'GET' },
      1,
    );
    if (!response.ok) {
      throw await parseErrorResponse(response);
    }
    return (await response.json()) as { readonly clip: ClipDetail; readonly serverTime: number };
  }

  async fetchClipBlob(clipId: string, kind: 'thumb' | 'image'): Promise<Blob> {
    const response = await this.request(
      `/api/v1/clips/${encodeURIComponent(clipId)}/${kind}`,
      { method: 'GET' },
      1,
    );
    if (!response.ok) {
      throw await parseErrorResponse(response);
    }
    return response.blob();
  }

  async createTextClip(params: {
    readonly text: string;
    readonly deviceAlias: string;
    readonly ttlSeconds: AllowedTtlSeconds;
    readonly idempotencyKey: string;
  }): Promise<CreateClipResponse> {
    const response = await this.request(
      '/api/v1/clips/text',
      {
        method: 'POST',
        headers: this.mutationHeaders({ 'Content-Type': 'application/json' }),
        body: JSON.stringify(params),
      },
      1,
    );
    if (!response.ok) {
      throw await parseErrorResponse(response);
    }
    return (await response.json()) as CreateClipResponse;
  }

  async createImageClip(params: {
    readonly bundle: ProcessedImageBundle;
    readonly deviceAlias: string;
    readonly ttlSeconds: AllowedTtlSeconds;
    readonly idempotencyKey: string;
  }): Promise<CreateClipResponse> {
    const form = new FormData();
    form.append('image', params.bundle.imageBlob, 'image');
    form.append('thumbnail', params.bundle.thumbBlob, 'thumb');
    form.append('deviceAlias', params.deviceAlias);
    form.append('ttlSeconds', String(params.ttlSeconds));
    form.append('idempotencyKey', params.idempotencyKey);

    const response = await this.request(
      '/api/v1/clips/image',
      {
        method: 'POST',
        headers: this.mutationHeaders(),
        body: form,
      },
      1,
    );
    if (!response.ok) {
      throw await parseErrorResponse(response);
    }
    return (await response.json()) as CreateClipResponse;
  }

  async deleteClip(clipId: string): Promise<DeleteClipResponse> {
    const response = await this.request(
      `/api/v1/clips/${encodeURIComponent(clipId)}`,
      {
        method: 'DELETE',
        headers: this.mutationHeaders(),
      },
      0,
    );
    if (!response.ok) {
      throw await parseErrorResponse(response);
    }
    return (await response.json()) as DeleteClipResponse;
  }

  async clearAllClips(): Promise<ClearAllResponse> {
    const response = await this.request(
      '/api/v1/clips',
      {
        method: 'DELETE',
        headers: this.mutationHeaders({ 'Content-Type': 'application/json' }),
        body: JSON.stringify({ confirm: 'CLEAR_ALL' }),
      },
      0,
    );
    if (!response.ok) {
      throw await parseErrorResponse(response);
    }
    return (await response.json()) as ClearAllResponse;
  }

  async logout(): Promise<{ readonly logoutUrl: string }> {
    const response = await this.request(
      '/api/v1/logout',
      {
        method: 'POST',
        headers: this.mutationHeaders(),
      },
      0,
    );
    if (!response.ok) {
      throw await parseErrorResponse(response);
    }
    return (await response.json()) as { readonly logoutUrl: string };
  }
}

export function generateIdempotencyKey(): string {
  if (typeof crypto.randomUUID === 'function') {
    return `idem_${crypto.randomUUID()}`;
  }
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  return `idem_${Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('')}`;
}
