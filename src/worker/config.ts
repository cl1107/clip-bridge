import {
  ALLOWED_TTL_SECONDS,
  DEFAULT_TTL_SECONDS,
  LIMITS,
} from '../shared/constants';
import type { LimitsConfigSnapshot } from '../shared/types';
import { AppError, type Env } from './types';

export interface RuntimeConfig {
  readonly appOrigin: string;
  readonly accessTeamDomain: string;
  readonly accessIssuer: string;
  readonly accessJwksUrl: string;
  readonly accessAud: string;
  readonly allowedEmails: ReadonlySet<string> | null;
  readonly encKeysRaw: string;
  readonly userMaxItems: number;
  readonly userMaxBytes: number;
  readonly siteMaxPayloadBytes: number;
  readonly siteDbWarnBytes: number;
  readonly siteDbStopBytes: number;
  readonly rateLimitPerMinute: number;
  readonly rateLimitPerDay: number;
}

const VALID_TEAM_DOMAIN_RE = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/;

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

function normalizeOrigin(raw: string | undefined): string | null {
  if (!raw || raw.trim() === '') return null;
  try {
    const parsed = new URL(raw.trim());
    const localTest = parsed.protocol === 'http:' && ['127.0.0.1', 'localhost'].includes(parsed.hostname);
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

  if (teamDomainRaw === '' || accessAud === '') {
    throw new AppError(
      503,
      'AUTH_NOT_CONFIGURED',
      '服务尚未完成 Cloudflare Access 认证配置，已拒绝访问。',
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

  let allowedEmails: ReadonlySet<string> | null = null;
  if (env.ALLOWED_EMAILS && env.ALLOWED_EMAILS.trim() !== '') {
    const emails = env.ALLOWED_EMAILS.split(',')
      .map((item) => item.trim().toLowerCase())
      .filter((item) => item.length > 0);
    if (emails.length > 0) {
      allowedEmails = new Set(emails);
    }
  }

  const accessIssuer = `https://${accessTeamDomain}`;
  const accessJwksUrl = `${accessIssuer}/cdn-cgi/access/certs`;

  return {
    appOrigin,
    accessTeamDomain,
    accessIssuer,
    accessJwksUrl,
    accessAud,
    allowedEmails,
    encKeysRaw,
    userMaxItems: parsePositiveInt(env.USER_MAX_ITEMS, LIMITS.USER_MAX_ITEMS, 1000),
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
  };
}

export function buildLimitsSnapshot(config: RuntimeConfig): LimitsConfigSnapshot {
  return {
    textMaxBytes: LIMITS.TEXT_MAX_BYTES,
    imageInputMaxBytes: LIMITS.IMAGE_INPUT_MAX_BYTES,
    imageMaxPixels: LIMITS.IMAGE_MAX_PIXELS,
    imageMaxLongEdge: LIMITS.IMAGE_MAX_LONG_EDGE,
    imageProcessedMaxBytes: LIMITS.IMAGE_PROCESSED_MAX_BYTES,
    thumbMaxBytes: LIMITS.THUMB_MAX_BYTES,
    userMaxItems: config.userMaxItems,
    userMaxBytes: config.userMaxBytes,
    rateLimitPerMinute: config.rateLimitPerMinute,
    rateLimitPerDay: config.rateLimitPerDay,
    allowedTtls: ALLOWED_TTL_SECONDS,
    defaultTtl: DEFAULT_TTL_SECONDS,
  };
}
