export type UserId = string & { readonly __brand: 'UserId' };
export type SessionId = string & { readonly __brand: 'SessionId' };
export type ClipId = string & { readonly __brand: 'ClipId' };
export type BlobKind = 'text' | 'thumb' | 'image';

export interface Env {
  readonly DB: D1Database;
  readonly FILES?: R2Bucket;
  readonly ASSETS?: Fetcher;
  readonly APP_ORIGIN?: string;
  readonly ACCESS_TEAM_DOMAIN?: string;
  readonly ACCESS_AUD?: string;
  readonly SUPER_ADMIN_EMAIL?: string;
  readonly CLIP_ENC_KEYS?: string;
  // Legacy variable kept in type for backward-compatibility; NOT used to gate ordinary password users
  readonly ALLOWED_EMAILS?: string;
  // Optional numeric overrides for tuning or testing
  readonly USER_MAX_ITEMS?: string;
  readonly USER_MAX_BYTES?: string;
  readonly SITE_MAX_PAYLOAD_BYTES?: string;
  readonly SITE_DB_WARN_BYTES?: string;
  readonly SITE_DB_STOP_BYTES?: string;
  readonly RATE_LIMIT_PER_MINUTE?: string;
  readonly RATE_LIMIT_PER_DAY?: string;
  readonly LOGIN_EMAIL_MAX_FAILS?: string;
  readonly LOGIN_IP_MAX_FAILS?: string;
}

export interface VerifiedIdentity {
  readonly issuer: string;
  readonly subject: string;
  readonly email: string;
  readonly tokenIat: number;
  readonly tokenExp: number;
}

export interface JwkKey {
  readonly kty: string;
  readonly kid?: string;
  readonly alg?: string;
  readonly use?: string;
  readonly n?: string;
  readonly e?: string;
}

export interface JwksDocument {
  readonly keys: readonly JwkKey[];
}

export interface SafeLogEntry {
  readonly level: 'info' | 'warn' | 'error';
  readonly event: string;
  readonly requestId: string;
  readonly method?: string;
  readonly path?: string;
  readonly status?: number;
  readonly code?: string;
  readonly durationMs?: number;
  readonly meta?: Readonly<Record<string, string | number | boolean>>;
}

export interface AppDeps {
  readonly fetchJwks?: (jwksUrl: string) => Promise<JwksDocument>;
  readonly now?: () => number;
  readonly log?: (entry: SafeLogEntry) => void;
  readonly getDbSizeOverride?: () => Promise<number | null>;
}

export class AppError extends Error {
  readonly status: number;
  readonly code: string;
  readonly retryAfterSeconds: number | undefined;

  constructor(
    status: number,
    code: string,
    message: string,
    retryAfterSeconds?: number,
  ) {
    super(message);
    this.name = 'AppError';
    this.status = status;
    this.code = code;
    this.retryAfterSeconds = retryAfterSeconds;
  }
}
