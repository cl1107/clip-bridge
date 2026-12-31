import {
  ALLOWED_TTL_SECONDS,
  DEFAULT_TTL_SECONDS,
  LIMITS,
  MAX_TTL_SECONDS,
  SESSION_POLICY,
  type AllowedTtlSeconds,
} from '../shared/constants';
import type { LimitsConfigSnapshot } from '../shared/types';
import { AppError, type Env } from './types';

export interface RuntimeConfig {
  readonly appOrigin: string;
  readonly accessTeamDomain: string;
  readonly accessIssuer: string;
  readonly accessJwksUrl: string;
  readonly accessAud: string;
  readonly superAdminEmail: string;
  readonly encKeysRaw: string;
  readonly userMaxItems: number;
  readonly userMaxBytes: number;
  readonly siteMaxPayloadBytes: number;
  readonly siteDbWarnBytes: number;
  readonly siteDbStopBytes: number;
  readonly rateLimitPerMinute: number;
  readonly rateLimitPerDay: number;
  readonly loginEmailMaxFails: number;
  readonly loginIpMaxFails: number;
}

const VALID_TEAM_DOMAIN_RE =
  /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/;
const VALID_EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

function parsePositiveInt(raw: string | undefined, fallback: number, maxAllowed: number): number {
  if (!raw || raw.trim() === '') return fallback;
  const parsed = Number.parseInt(raw.trim(), 10);
  if (!Number.isFinite(parsed) || parsed <= 0) return fallback;
  return Math.min(parsed, maxAllowed);
}

function normalizeTeamDomain(raw: string): string | null {
  let trimmed = raw.trim().toLowerCase();
  if (trimmed.startsWith('https://')) {
    trimmed = trimmed.slice('https://'.length);
  }
  trimmed = trimmed.replace(/\/+$/, '');
  if (!VALID_TEAM_DOMAIN_RE.test(trimmed)) {
    return null;
  }
  return trimmed;
}

export function normalizeEmailStrict(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const email = raw.trim().toLowerCase();
  if (email.length < 3 || email.length > 320 || !VALID_EMAIL_RE.test(email)) {
    return null;
  }
  return email;
}

function normalizeOrigin(raw: string | undefined): string | null {
  if (!raw || raw.trim() === '') return null;
  try {
    const parsed = new URL(raw.trim());
    const localTest =
      parsed.protocol === 'http:' && ['127.0.0.1', 'localhost'].includes(parsed.hostname);
    if (parsed.username || parsed.password || (parsed.protocol !== 'https:' && !localTest)) {
      return null;
    }
    if (parsed.pathname !== '/' || parsed.search !== '' || parsed.hash !== '') {
      return null;
    }
    return parsed.origin;
  } catch {
    return null;
  }
}

export function loadRuntimeConfig(env: Env): RuntimeConfig {
  const teamDomainRaw = env.ACCESS_TEAM_DOMAIN?.trim() ?? '';
  const accessAud = env.ACCESS_AUD?.trim() ?? '';
  const superAdminRaw = env.SUPER_ADMIN_EMAIL?.trim() ?? '';

  if (teamDomainRaw === '' || accessAud === '' || superAdminRaw === '') {
    throw new AppError(
      503,
      'AUTH_NOT_CONFIGURED',
      '服务尚未完成 Cloudflare Access 与超级管理员邮箱配置，已拒绝访问。',
    );
  }

  const accessTeamDomain = normalizeTeamDomain(teamDomainRaw);
  if (!accessTeamDomain) {
    throw new AppError(
      503,
      'AUTH_CONFIG_INVALID',
      'Cloudflare Access 团队域名配置无效，已拒绝访问。',
    );
  }

  const superAdminEmail = normalizeEmailStrict(superAdminRaw);
  if (!superAdminEmail) {
    throw new AppError(
      503,
      'AUTH_CONFIG_INVALID',
      'SUPER_ADMIN_EMAIL 配置无效，已拒绝访问。',
    );
  }

  const encKeysRaw = env.CLIP_ENC_KEYS?.trim() ?? '';
  if (encKeysRaw === '') {
    throw new AppError(
      503,
      'ENCRYPTION_NOT_CONFIGURED',
      '服务尚未配置应用层加密密钥，已拒绝访问。',
    );
  }

  const appOrigin = normalizeOrigin(env.APP_ORIGIN);
  if (!appOrigin) {
    throw new AppError(503, 'ORIGIN_CONFIG_INVALID', 'APP_ORIGIN 缺失或无效，已拒绝访问。');
  }

  const accessIssuer = `https://${accessTeamDomain}`;
  const accessJwksUrl = `${accessIssuer}/cdn-cgi/access/certs`;

  return {
    appOrigin,
    accessTeamDomain,
    accessIssuer,
    accessJwksUrl,
    accessAud,
    superAdminEmail,
    encKeysRaw,
    userMaxItems: parsePositiveInt(env.USER_MAX_ITEMS, LIMITS.USER_MAX_ITEMS, LIMITS.USER_QUOTA_ITEMS_HARD_CAP),
    userMaxBytes: parsePositiveInt(env.USER_MAX_BYTES, LIMITS.USER_MAX_BYTES, LIMITS.SITE_MAX_PAYLOAD_BYTES),
    siteMaxPayloadBytes: parsePositiveInt(
      env.SITE_MAX_PAYLOAD_BYTES,
      LIMITS.SITE_MAX_PAYLOAD_BYTES,
      400_000_000,
    ),
    siteDbWarnBytes: parsePositiveInt(
      env.SITE_DB_WARN_BYTES,
      LIMITS.SITE_DB_WARN_BYTES,
      450_000_000,
    ),
    siteDbStopBytes: parsePositiveInt(
      env.SITE_DB_STOP_BYTES,
      LIMITS.SITE_DB_STOP_BYTES,
      480_000_000,
    ),
    rateLimitPerMinute: parsePositiveInt(
      env.RATE_LIMIT_PER_MINUTE,
      LIMITS.RATE_LIMIT_PER_MINUTE,
      100,
    ),
    rateLimitPerDay: parsePositiveInt(
      env.RATE_LIMIT_PER_DAY,
      LIMITS.RATE_LIMIT_PER_DAY,
      2000,
    ),
    loginEmailMaxFails: parsePositiveInt(
      env.LOGIN_EMAIL_MAX_FAILS,
      SESSION_POLICY.LOGIN_EMAIL_MAX_FAILS,
      50,
    ),
    loginIpMaxFails: parsePositiveInt(
      env.LOGIN_IP_MAX_FAILS,
      SESSION_POLICY.LOGIN_IP_MAX_FAILS,
      200,
    ),
  };
}

export function buildLimitsSnapshot(
  config: RuntimeConfig,
  userLimits?: {
    readonly maxItems: number;
    readonly maxBytes: number;
    readonly defaultTtl: AllowedTtlSeconds;
    readonly maxTtl: AllowedTtlSeconds;
    readonly filesEnabled?: boolean;
  },
): LimitsConfigSnapshot {
  const maxTtl = userLimits?.maxTtl ?? MAX_TTL_SECONDS;
  const defaultTtlRaw = userLimits?.defaultTtl ?? DEFAULT_TTL_SECONDS;
  const allowedTtls = ALLOWED_TTL_SECONDS.filter((ttl) => ttl <= maxTtl);
  const defaultTtl = (defaultTtlRaw <= maxTtl ? defaultTtlRaw : allowedTtls[allowedTtls.length - 1] ?? DEFAULT_TTL_SECONDS);

  return {
    textMaxBytes: LIMITS.TEXT_MAX_BYTES,
    imageInputMaxBytes: LIMITS.IMAGE_INPUT_MAX_BYTES,
    imageMaxPixels: LIMITS.IMAGE_MAX_PIXELS,
    imageMaxLongEdge: LIMITS.IMAGE_MAX_LONG_EDGE,
    imageProcessedMaxBytes: LIMITS.IMAGE_PROCESSED_MAX_BYTES,
    thumbMaxBytes: LIMITS.THUMB_MAX_BYTES,
    fileMaxBytes: LIMITS.FILE_MAX_BYTES,
    fileChunkBytes: LIMITS.FILE_CHUNK_BYTES,
    filesEnabled: userLimits?.filesEnabled ?? false,
    userMaxItems: userLimits?.maxItems ?? config.userMaxItems,
    userMaxBytes: userLimits?.maxBytes ?? config.userMaxBytes,
    rateLimitPerMinute: config.rateLimitPerMinute,
    rateLimitPerDay: config.rateLimitPerDay,
    allowedTtls,
    defaultTtl,
    maxTtl,
  };
}
